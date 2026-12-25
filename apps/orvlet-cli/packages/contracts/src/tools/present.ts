// ============================================================
// Present Tool - declare and present final deliverables
// ============================================================
// Evidence for parity ledger row 405 (Deliverables present tool).

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const PRESENT_TOOL_NAME = "present";

export const DeliverableItemSchema = z
  .object({
    title: z.string().min(1).describe("Name or title of the deliverable"),
    path: z.string().optional().describe("File path relative to the workspace, if applicable"),
    kind: z
      .enum(["file", "artifact", "link", "diff", "report"])
      .default("file")
      .describe("Kind of deliverable"),
    action: z.enum(["created", "modified", "deleted"]).optional().describe("Action performed on file, if applicable"),
    description: z.string().optional().describe("Brief description of what was delivered or modified"),
    url: z.string().optional().describe("URL link if kind is link or external resource"),
  })
  .strict();

export type DeliverableItem = z.infer<typeof DeliverableItemSchema>;

export const PresentInputSchema = z
  .object({
    deliverables: z
      .array(DeliverableItemSchema)
      .min(1)
      .describe("List of final files, artifacts, links, or reports produced in this task"),
    summary: z
      .string()
      .min(1)
      .describe("Summary of what was accomplished and delivered to the user"),
  })
  .strict();

export type PresentInput = z.infer<typeof PresentInputSchema>;
export const PresentInputJsonSchema = lazyToolJsonSchema(PresentInputSchema);

export const PresentOutputSchema = z
  .object({
    status: z.literal("presented"),
    count: contractInteger().nonnegative(),
    summary: z.string(),
    deliverables: z.array(DeliverableItemSchema),
  })
  .strict();

export type PresentOutput = z.infer<typeof PresentOutputSchema>;
export const PresentOutputJsonSchema = lazyToolJsonSchema(PresentOutputSchema);

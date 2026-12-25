// ============================================================
// CreateWorkflow tool card display load (toolCallDisplaySchema members from rows.ts)
// ============================================================
// Split out of rows.ts: the workflow display + cause two-section schema pushed rows.ts over the max-lines limit,
// For the same reason (same precedent as workspace-hook-review.ts — the character-level schema is a single module).

import { z } from "zod";

// The CreateWorkflow display is a line-oriented projection independent of the model text; the length of diagnostic lines and single-line messages must be
// The protocol limits the length, so that continuously concatenated/replayed type-check results do not grow into unbounded load.
// Same for causalityGraph: the number of steps / paths / edges and the length of labels are bounded in the tool output limits; here is the mirror image
// The vocabulary of the chart is intentionally small: participant cards + flags (run after, `back` only to the back) +
// The phase module + return of items; analytics kind / certainty / exact / region are not included. The delivery side holds the causal facts by the sub-agent, the step layer
// The side controls the flow chart; step / path are only keys for the runtime state and the controller, no longer drawing the graph.
//
// The name is formed only at runtime (`` agent(`The researchers ${i + 1}`) ``); statically one can obtain the form: the first placeholder before
// the word count (head) and after the last placeholder (tail). At least one is present, both trimmed and containing real characters.
// Only the **data** changes: rendered as "Researchers"... the missing number name-pattern.ts fills in at render time, with no document in the projection
// (Same as anonymous — see the head of lane-name.ts).
const namePatternSchema = z
  .object({
    head: z.string().min(1).max(128).optional(),
    tail: z.string().min(1).max(128).optional(),
  })
  .strict();

// one side = runs after; The side of the transition and the side of the phase.`back` The Circle Returns (Returns and cycle and the counting,
// The painting is the same as the other sides.
const workflowEdgeSchema = z
  .object({
    from: z.string().min(1).max(64),
    to: z.string().min(1).max(64),
    back: z.literal(true).optional(),
  })
  .strict();

const toolCallCreateWorkflowCausalityGraphSchema = z
  .object({
    steps: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64),
            kind: z.enum(["ask", "world-read"]),
            label: z.string().min(1).max(128),
            // The Union `agent()` receiver let label When it falls to the bottom of the line, the name is in a static form.
            labelPattern: namePatternSchema.optional(),
            line: z.number().int().positive().optional(),
            column: z.number().int().positive().optional(),
            lane: z.string().min(1).max(64),
            lanes: z.array(z.string().min(1).max(64)).max(32).optional(),
            // Opening the site id, appeared only now may-set on the copy of the road opened (real-time connectivity key covered);
            // The field is additive Not to carry the old load as often passed .strict().
            source: z.string().min(1).max(64).optional(),
            // The author uses `phase("…")` The stage of the mark.
            // with the picture phases / phaseEdges / exits All present or absent.
            phase: z.string().min(1).max(64).optional(),
            repeat: z.enum(["stack", "serial"]).optional(),
          })
          .strict(),
      )
      .max(64),
    lanes: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64),
            name: z.string().min(1).max(128).optional(),
            // `name` The absence agent() The primary is the static shape of the template string with a hole; and name and the opposite.
            namePattern: namePatternSchema.optional(),
            line: z.number().int().positive().optional(),
            column: z.number().int().positive().optional(),
          })
          .strict(),
      )
      .max(32),
    // Participants = One workspace per stage / The number order is the transition order, the first is the beginner.
    // fan-out The family is based on the literal basis member, Unknown number one many The card.
    participants: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64),
            phase: z.string().min(1).max(64),
            lane: z.string().min(1).max(64),
            steps: z.array(z.string().min(1).max(64)).min(1).max(64),
            member: z
              .object({ index: z.number().int().nonnegative(), of: z.number().int().positive() })
              .strict()
              .optional(),
            many: z.literal(true).optional(),
          })
          .strict(),
      )
      .max(64),
    // Transmitted = Between the participants runs after; types It is crossed its product type (detector material, not on the flies).
    handoffs: z
      .array(
        workflowEdgeSchema
          .extend({ types: z.array(z.string().min(1).max(128)).min(1).max(8).optional() })
          .strict(),
      )
      .max(256),
    // Stage Dictionary: The author applies the grouping structure, the main image takes it as a nod phaseEdges / exits / Step.phase
    // All or nothing — zero sign screenshots are absent UI returning according to this step/the road view: zero membership stage is also on the table.
    // `unphased` none name, Showing the name UI and localized.
    phases: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64),
            name: z.string().min(1).max(128).optional(),
            line: z.number().int().positive().optional(),
            column: z.number().int().positive().optional(),
            // The other stages of running are still in this stage (their strand not yet join), The phase of order, not containing itself,
            // The absence of space time. is the nod fact and not the side — controls are not transferred from there, so don’t enter phaseEdges.
            // The time axis thus splits adjacent phases into a crossed "band", and the sidebar mini-track is drawn as double lines.
            alongside: z.array(z.string().min(1).max(64)).min(1).max(32).optional(),
          })
          .strict(),
      )
      .max(32)
      .optional(),
    phaseEdges: z.array(workflowEdgeSchema).max(128).optional(),
    // The control flow can complete normally in the following phase (the phase view of the "phase" → returns the "wire"; within the group it may be an empty array).
    exits: z.array(z.string().min(1).max(64)).max(32).optional(),
    sink: z.array(z.string().min(1).max(64)).max(64).optional(),
    truncated: z.boolean().optional(),
  })
  .strict();
export type ToolCallCreateWorkflowCausalityGraph = z.infer<
  typeof toolCallCreateWorkflowCausalityGraphSchema
>;

export const toolCallCreateWorkflowDisplaySchema = z
  .object({
    kind: z.literal("create_workflow"),
    ok: z.boolean(),
    errorCount: z.number().int().nonnegative(),
    diagnostics: z
      .array(
        z
          .object({
            line: z.number().int().nonnegative(),
            column: z.number().int().nonnegative(),
            code: z.number().int().nonnegative(),
            message: z.string().min(1).max(2_048),
          })
          .strict(),
      )
      .max(100),
    causalityGraph: toolCallCreateWorkflowCausalityGraphSchema.optional(),
    truncated: z.boolean().optional(),
  })
  .strict();
export type ToolCallCreateWorkflowDisplay = z.infer<typeof toolCallCreateWorkflowDisplaySchema>;

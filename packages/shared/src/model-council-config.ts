import { z } from "zod";
import {
  CROSS_LAB_MAX_MOTIONS,
  CROSS_LAB_MAX_STEPS_CAP,
  CROSS_LAB_MIN_QUORUM,
  councilProtocolSchema,
  crossLabExecutionModeSchema,
  crossLabMotionSchema,
  crossLabRosterPresetIdSchema,
  crossLabSeatIdSchema,
} from "./model-council-cross-lab-primitives.js";

export const COUNCIL_MAX_SEATS = 5;
export const COUNCIL_MAX_CRITERIA = 8;

/** `provider/model`, as the Evaluations list names models. */
export const comparisonModelIdSchema = z
  .string()
  .trim()
  .min(3)
  .max(512)
  .regex(/^[^/\s][^/]*\/.+$/u, "Use provider/model.");

export const councilPresetIdSchema = z.enum(["decision", "code-review", "design-critique", "red-team", "custom"]);
export type CouncilPresetId = z.infer<typeof councilPresetIdSchema>;

export const councilChairStrategySchema = z.enum(["single-pass", "rtv-bracket"]);
export type CouncilChairStrategy = z.infer<typeof councilChairStrategySchema>;

export const councilSeatConfigSchema = z.object({
  model: comparisonModelIdSchema,
  role: z.string().trim().min(1).max(160).optional(),
  nonVoting: z.boolean().optional(),
  seatId: crossLabSeatIdSchema.optional(),
  title: z.string().trim().min(1).max(120).optional(),
  mandate: z.string().trim().min(1).max(1200).optional(),
  fallbackModel: comparisonModelIdSchema.optional(),
  agentProfile: z.string().trim().min(1).max(120).optional(),
  /** Force serialization through `comparisonBatches` (for local-runtime external agents or local gateways). */
  localExecution: z.boolean().optional(),
}).strict();
export type CouncilSeatConfig = z.infer<typeof councilSeatConfigSchema>;

export const councilCriterionIdSchema = z.string().regex(/^[a-z0-9-]{1,64}$/u);
export const councilRubricCriterionSchema = z.object({
  id: councilCriterionIdSchema,
  label: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(400).optional(),
}).strict();
export type CouncilRubricCriterion = z.infer<typeof councilRubricCriterionSchema>;

export const councilSessionConfigSchema = z.object({
  preset: councilPresetIdSchema,
  seats: z.array(councilSeatConfigSchema).min(2).max(COUNCIL_MAX_SEATS),
  rubric: z.array(councilRubricCriterionSchema).min(1).max(COUNCIL_MAX_CRITERIA),
  targetBar: z.number().min(1).max(10).optional(),
  chairModel: comparisonModelIdSchema,
  autoRunChair: z.boolean().optional(),
  chairStrategy: councilChairStrategySchema.optional(),
  /** Protocol mode; absent defaults to legacy single-wave `blind-rubric`. */
  protocol: councilProtocolSchema.optional(),
  /** Execution isolation mode for `cross-lab-5x5` seats. */
  executionMode: crossLabExecutionModeSchema.optional(),
  rosterPresetId: crossLabRosterPresetIdSchema.optional(),
  quorum: z.number().int().min(CROSS_LAB_MIN_QUORUM).max(COUNCIL_MAX_SEATS).optional(),
  autoAdvanceWave2: z.boolean().optional(),
  maxAgentStepsPerWave: z.number().int().min(1).max(CROSS_LAB_MAX_STEPS_CAP).optional(),
  initialMotions: z.array(crossLabMotionSchema).max(CROSS_LAB_MAX_MOTIONS).optional(),
}).strict().superRefine(({ seats, rubric, protocol, quorum, initialMotions }, context) => {
  if (protocol === "cross-lab-5x5") {
    const seenSeatIds = new Set<string>();
    const seenModelTitles = new Set<string>();
    for (let index = 0; index < seats.length; index += 1) {
      const seat = seats[index]!;
      const seatId = seat.seatId ?? `seat-${index + 1}`;
      if (seenSeatIds.has(seatId)) {
        context.addIssue({ code: "custom", message: "Give each council seat a unique ID." });
        break;
      }
      seenSeatIds.add(seatId);
      const mandateKey = `${seat.model}\0${(seat.title ?? seat.role ?? seatId).toLowerCase()}`;
      if (seenModelTitles.has(mandateKey)) {
        context.addIssue({ code: "custom", message: "Give seats that share a model distinct titles or mandates." });
        break;
      }
      seenModelTitles.add(mandateKey);
    }
    const votingCount = seats.filter(({ nonVoting }) => !nonVoting).length;
    if (quorum !== undefined && quorum > votingCount) {
      context.addIssue({ code: "custom", message: "Council quorum cannot exceed the number of voting seats." });
    }
    if (initialMotions && new Set(initialMotions.map(({ id }) => id)).size !== initialMotions.length) {
      context.addIssue({ code: "custom", message: "Give each motion a unique ID." });
    }
  } else if (new Set(seats.map(({ model }) => model)).size !== seats.length) {
    context.addIssue({ code: "custom", message: "Choose a different model for each seat." });
  }
  if (seats.every(({ nonVoting }) => nonVoting)) {
    context.addIssue({ code: "custom", message: "Council needs at least one voting seat." });
  }
  if (new Set(rubric.map(({ id }) => id)).size !== rubric.length) {
    context.addIssue({ code: "custom", message: "Give each rubric criterion a unique ID." });
  }
});
export type CouncilSessionConfig = z.infer<typeof councilSessionConfigSchema>;

interface CouncilPreset {
  label: string;
  rubric: readonly CouncilRubricCriterion[];
  dissenter: boolean;
}

const correctness = { id: "correctness", label: "Correctness", description: "Check facts and reasoning against the supplied evidence." };
const clarity = { id: "clarity", label: "Clarity", description: "Make the findings and their implications easy to understand." };
const risk = { id: "risk-awareness", label: "Risk awareness", description: "Identify material uncertainty and likely downsides." };

export const COUNCIL_PRESETS: Readonly<Record<CouncilPresetId, CouncilPreset>> = {
  decision: {
    label: "Decision & trade-offs",
    rubric: [correctness, { id: "completeness", label: "Completeness" }, risk, clarity],
    dissenter: false,
  },
  "code-review": {
    label: "Code & architecture review",
    rubric: [
      correctness,
      { id: "architecture", label: "Architecture" },
      { id: "performance", label: "Performance" },
      { id: "security", label: "Security", description: "Identify defensive gaps and recommend mitigations." },
      { id: "testability", label: "Testability" },
    ],
    dissenter: false,
  },
  "design-critique": {
    label: "UI & design critique",
    rubric: [
      { id: "hierarchy", label: "Hierarchy" },
      { id: "typography", label: "Typography" },
      { id: "contrast", label: "Contrast & accessibility" },
      { id: "consistency", label: "Consistency" },
      clarity,
      { id: "density", label: "Calm & density" },
    ],
    dissenter: false,
  },
  "red-team": {
    label: "Adversarial red-team",
    rubric: [correctness, { id: "assumptions", label: "Assumptions" }, risk, clarity],
    dissenter: true,
  },
  custom: { label: "Custom", rubric: [], dissenter: false },
};

export function councilRubricLines(rubric: readonly CouncilRubricCriterion[]): string {
  return rubric.map(({ id, label, description }) => `- ${id}: ${label}${description ? ` — ${description}` : ""}`).join("\n");
}

/** The submitted content and this seat's rubric are the only inputs to a delegate. */
export function buildCouncilDelegatePrompt(
  prompt: string,
  seat: CouncilSeatConfig,
  rubric: readonly CouncilRubricCriterion[],
): [{ role: "system"; content: string }, { role: "user"; content: string }] {
  const instructions = [
    "Give an independent assessment of the submission. Explain actionable findings and uncertainty.",
    "Keep provider and model identities out of your response.",
    seat.role ? `Specialist lens: ${seat.role}` : "",
    seat.nonVoting ? "As the dissenter, challenge assumptions and identify missing evidence and credible counterarguments." : "",
    "Use this rubric:\n" + councilRubricLines(rubric),
  ];
  return [{ role: "system", content: instructions.filter(Boolean).join("\n") }, { role: "user", content: prompt }];
}

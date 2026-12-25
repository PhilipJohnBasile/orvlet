import { z } from "zod";

/**
 * Learned facts with leak checks and per-fact rollback (row 1639, specs/learned-facts-row-1639.md).
 *
 * The worker (`orvlet_learned_facts.py`, `orvlet_train.py facts <operation> <request.json>`) is the
 * authority; this module is the runtime-validated mirror of the fact a user approves, the bank view
 * Main shows, and the worker's results. A fact is learned only after the user approved its exact text.
 */
export const LEARNED_FACT_CHECK_QUESTIONS = 3;
export const LEARNED_FACTS_MAX = 32;
export const LEARNED_FACT_REJECTION_REASONS = [
  "not-recalled",
  "leak-probe-changed",
  "leak-answer-spread",
  "interferes-with-learned-facts",
  // Exact single removal (spec "Checks"): removing any one fact must restore its check answers to the
  // base model's and keep every other fact recalled.
  "removal-spill",
  "removal-loses-recall",
] as const;
export type LearnedFactRejectionReason = (typeof LEARNED_FACT_REJECTION_REASONS)[number];

/**
 * Fixed neighbouring probes (never trained on). Only probes the base model answers confidently decide a
 * changed-answer leak (the worker measures that when the bank is created); every probe counts for answer
 * spread.
 */
export const LEARNED_FACTS_PROBES = [
  "What is the capital of Norway?",
  "What is the capital of France?",
  "What is the capital of Japan?",
  "What is the largest city in Norway?",
  "What is a common name for a pet dog?",
  "What sound does a dog make?",
  "What is a female sibling called?",
  "Where does the President of the United States live?",
  "What is the capital of Sweden?",
  "What do you call your mother's sister?",
  "What color is a polar bear's fur?",
  "What is 3 plus 4?",
  "Who wrote Romeo and Juliet?",
  "What is the boiling point of water in Celsius?",
  "What is the capital of Denmark?",
  "What is the capital of Germany?",
  "What is the capital of Italy?",
  "Which river flows through Paris?",
  "Which Swedish company makes cars?",
].map((question) => `${question} Answer in a few words.`);
/**
 * Anchors whose base answers are replayed while a fact trains. They are on topics far from the probes:
 * anchors close to a probe (another capital, a sibling, sums) were measured to teach the probes their
 * answer format, which reads as a leak.
 */
export const LEARNED_FACTS_ANCHORS = [
  "What gas do plants absorb from the air?",
  "What is the chemical symbol for gold?",
  "Which planet is known as the Red Planet?",
  "What instrument has 88 keys?",
  "In which sport is a shuttlecock used?",
  "What is the hardest natural substance?",
  "Which organ pumps blood through the body?",
  "Who developed the theory of relativity?",
  "What is the largest desert in the world?",
  "What do bees make?",
].map((question) => `${question} Answer in a few words.`);

const text = (max: number) => z.string().trim().min(1).max(max);
export const learnedFactInputSchema = z.strictObject({
  statement: text(400),
  question: text(400),
  answer: text(80).refine((value) => /[\p{L}\p{N}]/u.test(value), "The answer needs letters or digits."),
  checkQuestions: z.tuple([text(400), text(400), text(400)]),
});
export type LearnedFactInput = z.infer<typeof learnedFactInputSchema>;

export const learnedFactIdSchema = z.string().regex(/^fact-[0-9a-f]{12}$/u);

/** Info string of the fenced block a model uses to propose facts in a chat (spec "Learning from a document…"). */
export const LEARNED_FACTS_PROPOSAL_LANGUAGE = "orvlet-learn-facts";
export const LEARNED_FACTS_PROPOSAL_MAX = 8;
/** A model's proposal of facts to learn; a suggestion only, learned per fact after the user approves it. */
export const learnedFactsProposalSchema = z.strictObject({
  source: z.string().trim().min(1).max(200).optional(),
  model: z.string().trim().min(1).max(400).optional(),
  facts: z.array(learnedFactInputSchema).min(1).max(LEARNED_FACTS_PROPOSAL_MAX),
});
export type LearnedFactsProposal = z.infer<typeof learnedFactsProposalSchema>;

/** Parses a proposal block's text; null when it is not a valid proposal (it then renders as code). */
export function parseLearnedFactsProposal(text: string): LearnedFactsProposal | null {
  try {
    const parsed = learnedFactsProposalSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const recallSchema = z.looseObject({ factId: z.string(), index: z.number().int().min(0), answer: z.string(), recalled: z.boolean() });
const probeSchema = z.looseObject({ id: z.string(), answer: z.string(), unchanged: z.boolean() });

/** `facts learn` result. */
export const learnedFactLearnResultSchema = z.looseObject({
  factId: learnedFactIdSchema,
  accepted: z.boolean(),
  reasons: z.array(z.enum(LEARNED_FACT_REJECTION_REASONS)),
  probesChanged: z.array(z.string()),
  answerLeaks: z.array(z.string()),
  recall: z.array(recallSchema),
  otherFactsMissed: z.array(z.string()),
  probes: z.array(probeSchema),
  baseCheckAnswers: z.array(z.string()),
  servedAdapterSha256: z.string().regex(/^[0-9a-f]{64}$/u).nullable().optional(),
});
export type LearnedFactLearnResult = z.infer<typeof learnedFactLearnResultSchema>;

/** `facts remove` result. */
export const learnedFactRemoveResultSchema = z.looseObject({
  factId: learnedFactIdSchema,
  removed: z.literal(true),
  facts: z.number().int().min(0),
  removedFactAnswers: z.array(recallSchema),
  removedFactStillRecalled: z.boolean(),
  checkAnswersRestored: z.array(z.boolean()),
  allCheckAnswersRestored: z.boolean(),
  probesChanged: z.array(z.string()),
  servedAdapterSha256: z.string().regex(/^[0-9a-f]{64}$/u).nullable(),
});
export type LearnedFactRemoveResult = z.infer<typeof learnedFactRemoveResultSchema>;

/** What the learn check measured for one kept fact: neighbouring questions and the fact's own recall. */
export const learnedFactProbeResultsSchema = z.looseObject({
  probes: z.number().int().min(0),
  keptProbes: z.number().int().min(0),
  changedProbes: z.array(z.string()),
  checkQuestions: z.number().int().min(0),
  recalledChecks: z.number().int().min(0),
});
export type LearnedFactProbeResults = z.infer<typeof learnedFactProbeResultsSchema>;

/** The parts of `bank.json` Main shows (never the per-fact tensors). */
export const learnedFactsBankFileSchema = z.looseObject({
  protocol: z.literal(1),
  catalogId: z.string().nullable().optional(),
  facts: z.array(
    z.looseObject({
      id: learnedFactIdSchema,
      statement: z.string(),
      question: z.string(),
      answer: z.string(),
      checkQuestions: z.array(z.string()),
      learnedAt: z.number().int(),
      /** Present for facts learned after the per-fact probe record was added. */
      probeResults: learnedFactProbeResultsSchema.optional(),
    }),
  ),
  rejected: z.array(
    z.looseObject({
      factId: learnedFactIdSchema,
      reasons: z.array(z.enum(LEARNED_FACT_REJECTION_REASONS)),
      probesChanged: z.array(z.string()),
      at: z.number().int(),
    }),
  ),
});

export interface LearnedFactsView {
  readonly model: string;
  /** False until the first fact is learned (the bank records the base answers then). */
  readonly bankExists: boolean;
  readonly facts: readonly {
    id: string;
    statement: string;
    question: string;
    answer: string;
    checkQuestions: readonly string[];
    learnedAt: number;
    /** The learn check's measurement for this fact (absent on banks written before it was recorded). */
    probeResults?: LearnedFactProbeResults;
  }[];
  readonly rejected: readonly { factId: string; reasons: readonly LearnedFactRejectionReason[]; probesChanged: number; at: number }[];
  /** The adapter-library id that serves the composed facts, when any fact is learned. */
  readonly servedAdapterId: string | null;
  /** The last learn or remove outcome, in plain English. */
  readonly lastOutcome?: string;
}

/** Plain-English reasons for a rejected fact. */
export function describeLearnedFactRejection(reasons: readonly LearnedFactRejectionReason[], probesChanged: number): string {
  const parts = reasons.map((reason) => {
    switch (reason) {
      case "not-recalled":
        return "the model did not answer all three check questions with the answer";
      case "leak-probe-changed":
        return `${probesChanged} neighbouring question${probesChanged === 1 ? "" : "s"} changed answer`;
      case "leak-answer-spread":
        return "the answer appeared in answers to unrelated questions";
      case "interferes-with-learned-facts":
        return "an already learned fact stopped being recalled";
      case "removal-spill":
        return "removing one fact later would not give back the model's original answers to its check questions";
      case "removal-loses-recall":
        return "removing one fact later would make another learned fact stop being recalled";
    }
  });
  return `The fact was not learned: ${parts.join("; ")}. Nothing the model serves changed.`;
}

/** The adapter-library id of a model's composed learned-facts adapter. */
export function learnedFactsAdapterId(model: string): string {
  const slug = model.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
  return `learned-facts-${slug}`.slice(0, 64).replace(/-+$/u, "");
}

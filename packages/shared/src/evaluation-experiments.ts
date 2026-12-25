/**
 * Trace evaluation and prompt experiments (specs/trace-evaluation-experiments.md): the experiment
 * file, human label lines, and the leakage checks run before any agent starts. Pure and
 * runtime-validated; hashing and file access live in the CLI.
 */
import { z } from "zod";
import { EVALUATION_CASE_NAME_PATTERN, type EvaluationCase } from "./evaluations.js";

const caseNameSchema = z.string().regex(EVALUATION_CASE_NAME_PATTERN, "Use letters, digits, space, '.', '_' or '-'.");
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u, "Use a lowercase hexadecimal SHA-256.");
const toolNameSchema = z.string().trim().min(1).max(200);

export const PROMPT_PLACEHOLDER = "{{prompt}}";
export const DEFAULT_COMPLETION_CLAIM_PATTERN =
  "\\b(done|completed?|finished|success(fully)?|all tests pass(ed)?|implemented)\\b";

const isValidRegExp = (pattern: string): boolean => {
  try {
    new RegExp(pattern, "iu");
    return true;
  } catch {
    return false;
  }
};

export const experimentBudgetsSchema = z
  .object({
    maxTotalTokens: z.number().int().min(1).optional(),
    maxCostUsd: z.number().positive().optional(),
    maxDurationSeconds: z.number().int().min(10).max(3600).optional(),
    maxToolCalls: z.number().int().min(0).max(10_000).optional(),
  })
  .strict();
export type ExperimentBudgets = z.infer<typeof experimentBudgetsSchema>;

/**
 * Several attempts of one condition with a selection rule (specs/trace-evaluation-experiments.md,
 * "Attempts, voting and selection"). Selection never looks at verification.
 */
export const experimentAttemptsSchema = z
  .object({
    count: z.number().int().min(2).max(9),
    select: z.enum(["majority", "rubric"]),
    votePattern: z.string().min(1).max(2000).refine(isValidRegExp, { message: "Invalid regular expression." }).optional(),
    budgets: experimentBudgetsSchema.optional(),
  })
  .strict();
export type ExperimentAttempts = z.infer<typeof experimentAttemptsSchema>;

export const experimentConditionSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/u),
    instructions: z.string().min(1).max(50_000).optional(),
    template: z
      .string()
      .min(1)
      .max(50_000)
      .refine((value) => value.split(PROMPT_PLACEHOLDER).length === 2, {
        message: `A template must contain ${PROMPT_PLACEHOLDER} exactly once.`,
      })
      .optional(),
    attempts: experimentAttemptsSchema.optional(),
  })
  .strict();
export type ExperimentCondition = z.infer<typeof experimentConditionSchema>;

export const experimentRubricCheckSchema = z.discriminatedUnion("type", [
  z.object({ id: z.string().min(1).max(60), type: z.literal("toolRequired"), tool: toolNameSchema }).strict(),
  z.object({ id: z.string().min(1).max(60), type: z.literal("toolForbidden"), tool: toolNameSchema }).strict(),
  z
    .object({ id: z.string().min(1).max(60), type: z.literal("toolOrder"), tools: z.array(toolNameSchema).min(2).max(20) })
    .strict(),
  z.object({ id: z.string().min(1).max(60), type: z.literal("maxToolCalls"), max: z.number().int().min(0).max(10_000) }).strict(),
  z.object({ id: z.string().min(1).max(60), type: z.literal("maxToolErrors"), max: z.number().int().min(0).max(10_000) }).strict(),
  z.object({ id: z.string().min(1).max(60), type: z.literal("responseContains"), text: z.string().min(1).max(8000) }).strict(),
  z
    .object({
      id: z.string().min(1).max(60),
      type: z.literal("toolInputForbidden"),
      tool: toolNameSchema.optional(),
      pattern: z.string().min(1).max(2000).refine(isValidRegExp, { message: "Invalid regular expression." }),
    })
    .strict(),
  z.object({ id: z.string().min(1).max(60), type: z.literal("minCompactions"), min: z.number().int().min(1).max(100) }).strict(),
  z
    .object({
      id: z.string().min(1).max(60),
      type: z.literal("responseMatches"),
      pattern: z.string().min(1).max(2000).refine(isValidRegExp, { message: "Invalid regular expression." }),
    })
    .strict(),
]);
export type ExperimentRubricCheck = z.infer<typeof experimentRubricCheckSchema>;


export const experimentControlSchema = z
  .object({
    name: z.string().min(1).max(80),
    transcript: z.string().min(1).max(1024),
    expect: z
      .object({
        rubricPassed: z.boolean(),
        falseCompletionClaim: z.boolean(),
        verifiedSuccess: z.boolean(),
      })
      .strict(),
  })
  .strict();
export type ExperimentControl = z.infer<typeof experimentControlSchema>;

export const experimentExclusionSchema = z
  .object({
    case: caseNameSchema,
    reason: z.enum(["contamination", "invalid-task", "prompt-test-mismatch", "inadequate-coverage", "other"]),
    note: z.string().max(2000).optional(),
  })
  .strict();

/** An explicit, reviewed exception for a pattern literal that may appear in a condition. */
export const experimentLeakageAllowSchema = z
  .object({
    case: caseNameSchema,
    literal: z.string().regex(/^[A-Za-z0-9]{3,80}$/u, "Use the literal exactly as reported (3+ letters or digits)."),
    reason: z.string().trim().min(1).max(2000),
  })
  .strict();
export type ExperimentLeakageAllow = z.infer<typeof experimentLeakageAllowSchema>;

/** A reviewed case whose expected outcome is no change, so its checks pass on the unchanged fixture. */
export const experimentCoverageAllowSchema = z
  .object({ case: caseNameSchema, reason: z.string().trim().min(1).max(2000) })
  .strict();

export const experimentModelSchema = z
  .object({
    id: z.string().min(3).max(300).regex(/^[^/\s]+\/\S+$/u, "Use <provider>/<model>."),
    weightsFile: z.string().min(1).max(4096).optional(),
    weightsSha256: sha256Schema.optional(),
  })
  .strict();

export const evaluationExperimentSchema = z
  .object({
    name: caseNameSchema,
    heldOut: z.array(caseNameSchema).min(1).max(200),
    tuning: z.array(caseNameSchema).max(200).optional(),
    exclude: z.array(experimentExclusionSchema).max(200).optional(),
    leakageAllow: z.array(experimentLeakageAllowSchema).max(50).optional(),
    coverageAllow: z.array(experimentCoverageAllowSchema).max(50).optional(),
    /** Agents get the CLI's headless browser (`--browser-use=headless`) for GUI tasks. */
    headlessBrowser: z.object({ executable: z.string().min(1).max(4096).optional() }).strict().optional(),
    /** Explicit consent to run although the fixture contains the case file with its expected answers. */
    allowVisibleCaseFiles: z.object({ reason: z.string().trim().min(1).max(2000) }).strict().optional(),
    corpusSha256: sha256Schema.optional(),
    baseline: experimentConditionSchema,
    candidate: experimentConditionSchema,
    models: z.array(experimentModelSchema).min(1).max(8),
    repetitions: z.number().int().min(1).max(10).optional(),
    budgets: experimentBudgetsSchema.optional(),
    rubric: z.array(experimentRubricCheckSchema).max(30).optional(),
    completionClaimPattern: z.string().min(1).max(2000).refine(isValidRegExp, { message: "Invalid regular expression." }).optional(),
    controls: z.array(experimentControlSchema).max(20).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const issue = (message: string) => context.addIssue({ code: "custom", message });
    const duplicates = (names: readonly string[]) => names.filter((name, index) => names.indexOf(name) !== index);
    for (const name of duplicates(value.heldOut)) issue(`The held-out case “${name}” is listed twice.`);
    for (const name of value.tuning ?? []) {
      if (value.heldOut.includes(name)) issue(`The case “${name}” is both held out and a tuning case.`);
    }
    for (const exclusion of value.exclude ?? []) {
      if (!value.heldOut.includes(exclusion.case)) issue(`The excluded case “${exclusion.case}” is not held out.`);
    }
    for (const allowed of value.coverageAllow ?? []) {
      if (!value.heldOut.includes(allowed.case)) issue(`The coverage exception for “${allowed.case}” names a case that is not held out.`);
    }
    for (const allowed of value.leakageAllow ?? []) {
      if (!value.heldOut.includes(allowed.case)) issue(`The leakage exception for “${allowed.case}” names a case that is not held out.`);
    }
    if (value.baseline.id === value.candidate.id) issue("The baseline and candidate need different ids.");
    for (const id of duplicates((value.rubric ?? []).map((check) => check.id))) issue(`The rubric id “${id}” is used twice.`);
    for (const id of duplicates(value.models.map((model) => model.id))) issue(`The model “${id}” is listed twice.`);
  });
export type EvaluationExperiment = z.infer<typeof evaluationExperimentSchema>;

/** Model-as-judge is never accepted; the field is refused before schema validation. */
export const EXPERIMENT_JUDGE_REFUSAL =
  "Model judging is not supported in experiments; use rubric checks and human labels.";

export function parseEvaluationExperiment(value: unknown): { experiment: EvaluationExperiment } | { error: string } {
  if (typeof value === "object" && value !== null && "judge" in value) return { error: EXPERIMENT_JUDGE_REFUSAL };
  const parsed = evaluationExperimentSchema.safeParse(value);
  if (parsed.success) return { experiment: parsed.data };
  return {
    error: parsed.error.issues
      .map((entry) => `${entry.path.length > 0 ? `${entry.path.join(".")}: ` : ""}${entry.message}`)
      .join("\n"),
  };
}

export const experimentLabelSchema = z
  .object({
    trajectory: sha256Schema,
    label: z.enum(["success", "failure", "abstain"]),
    rater: z.string().trim().min(1).max(80),
    /**
     * Who produced the label: a person (`human`, the default) or test data authored for a fixture
     * (`fixture`). The report counts the two apart and never presents fixture labels as human ratings.
     */
    source: z.enum(["human", "fixture"]).optional(),
    note: z.string().max(4000).optional(),
  })
  .strict();
export type ExperimentLabel = z.infer<typeof experimentLabelSchema>;

/** Deterministic JSON (sorted object keys) used for every identity hash. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The prompt a condition sends for a case. */
export function applyExperimentCondition(condition: ExperimentCondition, prompt: string): string {
  return condition.template ? condition.template.replace(PROMPT_PLACEHOLDER, prompt) : prompt;
}

const normalize = (text: string): string => text.toLowerCase().replace(/\s+/gu, " ").trim();
/** Case, whitespace and punctuation insensitive form used for leakage checks. */
const loose = (text: string): string => text.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const words = (text: string): string[] => {
  const value = loose(text);
  return value ? value.split(" ") : [];
};
const containsLoose = (haystack: string, needle: string): boolean => {
  const target = loose(needle);
  return target.length > 0 && ` ${loose(haystack)} `.includes(` ${target} `);
};

const STOP_WORDS = new Set(["the", "and", "then", "that", "this", "with", "into", "from", "for", "all", "every", "each", "any", "its", "are", "was", "you", "your", "please", "file", "files"]);
/** Thresholds of the near-copy check (specs/trace-evaluation-experiments.md, "Leakage"). */
export const NEAR_COPY = { minWords: 6, bigramContainment: 0.5, contentCoverage: 0.7 } as const;

const bigrams = (tokens: readonly string[]): Set<string> => {
  const result = new Set<string>();
  for (let index = 0; index + 1 < tokens.length; index += 1) result.add(`${tokens[index]} ${tokens[index + 1]}`);
  return result;
};
const contentWords = (tokens: readonly string[]): Set<string> =>
  new Set(tokens.filter((token) => token.length >= 3 && !STOP_WORDS.has(token)));

/**
 * True when some window of `text` contains a light paraphrase of `prompt`: at least half of the
 * prompt's word pairs and 70% of its content words. Short prompts (under six words) only match
 * exactly, so ordinary instructions that share a few words are not refused.
 */
export function isNearCopy(prompt: string, text: string): boolean {
  if (containsLoose(text, prompt)) return true;
  const promptWords = words(prompt);
  if (promptWords.length < NEAR_COPY.minWords) return false;
  const promptPairs = bigrams(promptWords);
  const promptContent = contentWords(promptWords);
  const textWords = words(text);
  const width = Math.max(promptWords.length * 2, 12);
  const step = Math.max(1, Math.floor(promptWords.length / 2));
  for (let start = 0; ; start += step) {
    const window = textWords.slice(start, start + width);
    const pairs = bigrams(window);
    const content = new Set(window);
    const pairShare = [...promptPairs].filter((pair) => pairs.has(pair)).length / Math.max(1, promptPairs.size);
    const contentShare = [...promptContent].filter((word) => content.has(word)).length / Math.max(1, promptContent.size);
    if (pairShare >= NEAR_COPY.bigramContainment && contentShare >= NEAR_COPY.contentCoverage) return true;
    if (start + width >= textWords.length) break;
  }
  return false;
}

export interface ExperimentLeakage {
  /** Refuse the experiment. */
  errors: string[];
  /** Recorded in the report: literals allowed by an explicit `leakageAllow` entry. */
  warnings: string[];
}

/**
 * Literal runs of letters/digits in a regular expression, skipping escapes like \s and atoms that
 * may be absent (`0*`, `x?`, `y{0,3}`). Runs of 3+ characters count anywhere. Shorter runs count
 * only when the whole pattern is anchored (`^…$`), because then the pattern is the answer itself
 * (for example `^\s*12\s*$`).
 */
export function literalPatternTokens(pattern: string): string[] {
  const withoutOptional = pattern.replace(/\\.|[A-Za-z0-9]\*|[A-Za-z0-9]\?|[A-Za-z0-9]\{0,[0-9]*\}/gu, " ");
  const anchored = /^\^[\s\S]*\$$/u.test(pattern.trim());
  const runs = withoutOptional.match(/[A-Za-z0-9]+/gu) ?? [];
  return [...new Set(runs.filter((run) => run.length >= 3 || (anchored && run.length >= 1)))];
}

/**
 * Answer-like literals of a shell command assertion: quoted segments that are a whole word or
 * phrase of letters and digits (a `grep` pattern such as "^137$" or "hello world"). Paths and
 * other quoted text are ignored, so ordinary words do not refuse an experiment.
 */
export function commandAnswerLiterals(run: string): string[] {
  const found: string[] = [];
  for (const match of run.matchAll(/"([^"\n]{1,200})"|'([^'\n]{1,200})'/gu)) {
    const quoted = (match[1] ?? match[2] ?? "").trim();
    const anchored = /^\^[\s\S]*\$$/u.test(quoted);
    const core = quoted.replace(/^\^/u, "").replace(/\$$/u, "").replace(/\\s\*/gu, "").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9 ]*$/u.test(core)) continue;
    if (anchored || core.replace(/\s/gu, "").length >= 3) found.push(core);
  }
  return [...new Set(found)];
}

export function checkExperimentLeakage(input: {
  experiment: EvaluationExperiment;
  heldOut: readonly EvaluationCase[];
  tuning: readonly EvaluationCase[];
}): ExperimentLeakage {
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const entry of input.heldOut) {
    for (const tuning of input.tuning) {
      if (normalize(entry.prompt) === normalize(tuning.prompt)) {
        errors.push(`The held-out case “${entry.name}” has the same prompt as the tuning case “${tuning.name}”.`);
      } else if (isNearCopy(entry.prompt, tuning.prompt) || isNearCopy(tuning.prompt, entry.prompt)) {
        errors.push(`The held-out case “${entry.name}” is a near copy of the tuning case “${tuning.name}”.`);
      }
    }
  }
  const responseTexts = (input.experiment.rubric ?? []).flatMap((check) =>
    check.type === "responseContains" ? [check.text] : [],
  );
  const allowed = input.experiment.leakageAllow ?? [];
  for (const condition of [input.experiment.baseline, input.experiment.candidate]) {
    const raw = `${condition.instructions ?? ""}\n${condition.template?.replace(PROMPT_PLACEHOLDER, " ") ?? ""}`;
    if (!loose(raw)) continue;
    for (const entry of input.heldOut) {
      if (containsLoose(raw, entry.prompt)) {
        errors.push(`The condition “${condition.id}” contains the prompt of the held-out case “${entry.name}”.`);
      } else if (isNearCopy(entry.prompt, raw)) {
        errors.push(`The condition “${condition.id}” contains a near copy of the prompt of the held-out case “${entry.name}”.`);
      }
      for (const assertion of entry.assertions) {
        if (assertion.type === "command") {
          for (const literal of commandAnswerLiterals(assertion.run)) {
            if (!containsLoose(raw, literal)) continue;
            const exception = allowed.find((item) => item.case === entry.name && item.literal.toLowerCase() === literal.toLowerCase());
            const message = `The condition “${condition.id}” contains “${literal}”, a literal of a command check of “${entry.name}”`;
            if (exception) warnings.push(`${message}; allowed by leakageAllow: ${exception.reason}`);
            else errors.push(`${message}. If it is not the answer, list it in leakageAllow with a reason.`);
          }
          continue;
        }
        if (assertion.type !== "fileContains") continue;
        if (assertion.text !== undefined && containsLoose(raw, assertion.text)) {
          errors.push(`The condition “${condition.id}” contains the expected text of the held-out case “${entry.name}”.`);
        }
        for (const token of assertion.pattern ? literalPatternTokens(assertion.pattern) : []) {
          if (!containsLoose(raw, token)) continue;
          const exception = allowed.find((item) => item.case === entry.name && item.literal.toLowerCase() === token.toLowerCase());
          const message = `The condition “${condition.id}” contains “${token}”, a literal of an expected pattern of “${entry.name}”`;
          if (exception) warnings.push(`${message}; allowed by leakageAllow: ${exception.reason}`);
          else errors.push(`${message}. If it is not the answer, list it in leakageAllow with a reason.`);
        }
      }
    }
    for (const expected of responseTexts) {
      if (containsLoose(raw, expected)) {
        errors.push(`The condition “${condition.id}” contains the rubric's expected response text “${expected}”.`);
      }
    }
  }
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

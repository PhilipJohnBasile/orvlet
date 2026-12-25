import { z } from "zod";
import {
  SYNTHETIC_VERIFICATION_MAX_ATTEMPTS,
  syntheticSampleVerificationSchema,
  syntheticTrainingVerifierIdSchema,
  syntheticTrainingVerifierSpecSchema,
} from "./syntheticVerificationV153Row1548.js";

const plainText = (maximum: number) =>
  z
    .string()
    .max(maximum)
    .refine((value) => !hasControlCharacters(value), "Control characters are not allowed.");
const nonEmptyPlainText = (maximum: number) => plainText(maximum).refine((value) => value.trim().length > 0, "Enter non-empty text.");

function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d) || codePoint === 0x7f;
  });
}

const recipeId = z.string().uuid();
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const timestamp = z.number().int().nonnegative();

export const SYNTHETIC_RECIPE_MAX_COUNT = 10;
export const SYNTHETIC_RECIPE_MAX_OUTPUT_TOKENS = 1024;
export const SYNTHETIC_RECIPE_MAX_RESPONSE_CHARACTERS = 16_384;

/** Maps the model's one text response into a shape accepted by Orvlet's current SFT dataset parser. */
export const syntheticTrainingOutputMappingSchema = z.discriminatedUnion("format", [
  z.object({ format: z.literal("text"), responseField: z.literal("text") }).strict(),
  z
    .object({
      format: z.literal("chat"),
      promptField: z.literal("messages.user.content"),
      responseField: z.literal("messages.assistant.content"),
    })
    .strict(),
  z
    .object({ format: z.literal("completions"), promptField: z.literal("prompt"), responseField: z.literal("completion") })
    .strict(),
]);
export type SyntheticTrainingOutputMapping = z.infer<typeof syntheticTrainingOutputMappingSchema>;

const syntheticTrainingRecipeFields = z
  .object({
    title: nonEmptyPlainText(120),
    systemPrompt: nonEmptyPlainText(4_096),
    promptTemplate: nonEmptyPlainText(4_096),
    difficulty: z.enum(["easy", "medium", "hard"]),
    outputMapping: syntheticTrainingOutputMappingSchema,
    temperature: z.number().finite().min(0).max(2),
    maxOutputTokens: z.number().int().positive().max(SYNTHETIC_RECIPE_MAX_OUTPUT_TOKENS),
    /** Optional declared domain verifier; when present, only passing accepted samples are exported. */
    verifier: syntheticTrainingVerifierSpecSchema.optional(),
    /**
     * Repair mode (row 1548). The prompt template must contain `{{broken}}`; the response is the
     * repaired program. Needs an executing verifier: the broken input must fail it and the repaired
     * output must pass it, in the same toolchain, before a sample counts as a verified repair.
     */
    repair: z.object({ brokenInput: nonEmptyPlainText(4_096) }).strict().optional(),
  })
  .strict();

function promptTemplateProblem(template: string, repair = false): string | undefined {
  const matches = [...template.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/gu)];
  const allowed = new Set(["seed", "difficulty", "sampleIndex", ...(repair ? ["broken"] : [])]);
  if (matches.some((match) => !allowed.has(match[1] ?? ""))) return repair ? "Placeholders must be seed, difficulty, sampleIndex or broken." : "Placeholders must be seed, difficulty or sampleIndex.";
  if (repair && !matches.some((match) => match[1] === "broken")) return "A repair recipe's prompt template must contain {{broken}}.";
  const residue = template.replace(/\{\{\s*[^{}]+?\s*\}\}/gu, "");
  if (residue.includes("{{") || residue.includes("}}")) return "The prompt template has an incomplete placeholder.";
  return template.trim() ? undefined : "Enter a prompt template.";
}

function validatePromptTemplate(
  recipe: { readonly promptTemplate: string; readonly repair?: { readonly brokenInput: string } | undefined; readonly verifier?: { readonly id: string } | undefined },
  context: z.RefinementCtx,
) {
  const problem = promptTemplateProblem(recipe.promptTemplate, recipe.repair !== undefined);
  if (recipe.repair && !(recipe.verifier?.id === "python-execute" || recipe.verifier?.id === "javascript-execute")) {
    context.addIssue({ code: "custom", path: ["repair"], message: "A repair recipe needs an executing verifier (Python or JavaScript execution)." });
  }
  if (problem) {
    context.addIssue({ code: "custom", path: ["promptTemplate"], message: problem });
  }
}

export const syntheticTrainingRecipeDraftSchema = syntheticTrainingRecipeFields.superRefine(validatePromptTemplate);
export type SyntheticTrainingRecipeDraft = z.infer<typeof syntheticTrainingRecipeDraftSchema>;

export const syntheticTrainingRecipeSchema = syntheticTrainingRecipeFields
  .extend({ id: recipeId, createdAt: timestamp, updatedAt: timestamp })
  .strict()
  .superRefine(validatePromptTemplate);
export type SyntheticTrainingRecipe = z.infer<typeof syntheticTrainingRecipeSchema>;

export const syntheticTrainingSampleReviewSchema = z.enum(["pending", "accepted", "rejected"]);
export const syntheticTrainingSampleSchema = z
  .object({
    id: recipeId,
    sampleIndex: z.number().int().positive().max(SYNTHETIC_RECIPE_MAX_COUNT),
    prompt: nonEmptyPlainText(8_192),
    response: nonEmptyPlainText(SYNTHETIC_RECIPE_MAX_RESPONSE_CHARACTERS),
    promptSHA256: digest,
    responseSHA256: digest,
    generatedAt: timestamp,
    review: syntheticTrainingSampleReviewSchema,
    /** Whether generation applied constrained decoding; absent on samples saved before row 1548. */
    constrainedDecode: z.boolean().optional(),
    /** Every verifier attempt, oldest first; failed and unjudged attempts are never removed. */
    verifications: z.array(syntheticSampleVerificationSchema).max(SYNTHETIC_VERIFICATION_MAX_ATTEMPTS).optional(),
  })
  .strict();
export type SyntheticTrainingSample = z.infer<typeof syntheticTrainingSampleSchema>;

export const syntheticTrainingRunStatusSchema = z.enum(["running", "complete", "partial", "cancelled", "interrupted"]);
export const syntheticTrainingRunSchema = z
  .object({
    id: recipeId,
    requestId: recipeId,
    recipeId,
    recipeSHA256: digest,
    recipe: syntheticTrainingRecipeSchema,
    modelId: nonEmptyPlainText(2_048),
    seed: nonEmptyPlainText(2_048),
    sampleCount: z.number().int().positive().max(SYNTHETIC_RECIPE_MAX_COUNT),
    maxOutputTokens: z.number().int().positive().max(SYNTHETIC_RECIPE_MAX_OUTPUT_TOKENS),
    createdAt: timestamp,
    finishedAt: timestamp.optional(),
    status: syntheticTrainingRunStatusSchema,
    samples: z.array(syntheticTrainingSampleSchema).max(SYNTHETIC_RECIPE_MAX_COUNT),
  })
  .strict()
  .superRefine((run, context) => {
    if (run.samples.some((sample, index) => sample.sampleIndex !== index + 1)) {
      context.addIssue({ code: "custom", path: ["samples"], message: "Samples must preserve their one-based generation order." });
    }
    if (run.samples.length > run.sampleCount) {
      context.addIssue({ code: "custom", path: ["samples"], message: "A run cannot contain more samples than requested." });
    }
  });
export type SyntheticTrainingRun = z.infer<typeof syntheticTrainingRunSchema>;

export const syntheticTrainingRunSummarySchema = z
  .object({
    id: recipeId,
    recipeId,
    modelId: nonEmptyPlainText(2_048),
    seed: nonEmptyPlainText(2_048),
    sampleCount: z.number().int().positive().max(SYNTHETIC_RECIPE_MAX_COUNT),
    generatedCount: z.number().int().nonnegative().max(SYNTHETIC_RECIPE_MAX_COUNT),
    acceptedCount: z.number().int().nonnegative().max(SYNTHETIC_RECIPE_MAX_COUNT),
    createdAt: timestamp,
    status: syntheticTrainingRunStatusSchema,
  })
  .strict();
export type SyntheticTrainingRunSummary = z.infer<typeof syntheticTrainingRunSummarySchema>;

export const syntheticTrainingRecipeListSchema = z
  .object({
    recipes: z.array(syntheticTrainingRecipeSchema).max(200),
    recipeDigests: z.record(recipeId, digest),
    runs: z.array(syntheticTrainingRunSummarySchema).max(10_000),
  })
  .strict();
export type SyntheticTrainingRecipeList = z.infer<typeof syntheticTrainingRecipeListSchema>;

export const syntheticTrainingRecipeExportSchema = z
  .object({
    id: recipeId,
    runId: recipeId,
    recipeId,
    name: nonEmptyPlainText(120),
    jsonlPath: nonEmptyPlainText(4_096),
    jsonlSHA256: digest,
    manifestPath: nonEmptyPlainText(4_096),
    manifestSHA256: digest,
    acceptedCount: z.number().int().positive().max(SYNTHETIC_RECIPE_MAX_COUNT),
    format: z.enum(["text", "chat", "completions"]),
  })
  .strict();
export type SyntheticTrainingRecipeExport = z.infer<typeof syntheticTrainingRecipeExportSchema>;

export const syntheticTrainingExportManifestSchema = z
  .object({
    format: z.literal("orvlet.synthetic-training-export"),
    version: z.literal(1),
    id: recipeId,
    runId: recipeId,
    recipeId,
    recipeSHA256: digest,
    recipe: syntheticTrainingRecipeSchema,
    modelId: nonEmptyPlainText(2_048),
    seed: nonEmptyPlainText(2_048),
    createdAt: timestamp,
    outputMapping: syntheticTrainingOutputMappingSchema,
    jsonlSHA256: digest,
    samples: z
      .array(z.object({
        id: recipeId,
        sampleIndex: z.number().int().positive().max(SYNTHETIC_RECIPE_MAX_COUNT),
        promptSHA256: digest,
        responseSHA256: digest,
        generatedAt: timestamp,
        verification: syntheticSampleVerificationSchema.optional(),
      }).strict())
      .min(1)
      .max(SYNTHETIC_RECIPE_MAX_COUNT),
    /**
     * Present only when the recipe declared a verifier (row 1548). States exactly what the admitted
     * samples' verification establishes: text that parses in the declared toolchain. It never
     * establishes correctness, execution, safety or a verified repair, and `repairClaim` is always false.
     */
    verificationScope: z
      .object({
        verifierId: syntheticTrainingVerifierIdSchema,
        establishes: z.enum(["parses-in-declared-toolchain", "runs-to-completion-in-sandbox"]),
        /**
         * True only for a repair recipe whose every exported sample passed the execute verifier
         * after the recipe's broken input (digest in `repairBrokenSHA256`) failed that same verifier.
         */
        repairClaim: z.boolean(),
        repairBrokenSHA256: digest.optional(),
      })
      .strict()
      .superRefine((scope, context) => {
        if (scope.repairClaim !== (scope.repairBrokenSHA256 !== undefined)) {
          context.addIssue({ code: "custom", path: ["repairClaim"], message: "A repair claim must name the broken input digest, and only a repair claim may." });
        }
      })
      .optional(),
    /** Accepted samples that were kept out of the export because their verifier did not pass. */
    excluded: z
      .object({
        failed: z.number().int().nonnegative().max(SYNTHETIC_RECIPE_MAX_COUNT),
        unjudged: z.number().int().nonnegative().max(SYNTHETIC_RECIPE_MAX_COUNT),
      })
      .strict()
      .optional(),
    manifestSHA256: digest,
  })
  .strict()
  .superRefine((manifest, context) => {
    if (manifest.recipe.id !== manifest.recipeId) {
      context.addIssue({ code: "custom", path: ["recipeId"], message: "The recipe snapshot ID does not match the export." });
    }
  });
export type SyntheticTrainingExportManifest = z.infer<typeof syntheticTrainingExportManifestSchema>;

export function renderSyntheticTrainingPrompt(
  recipe: Pick<SyntheticTrainingRecipeDraft, "promptTemplate" | "difficulty"> & { readonly repair?: { readonly brokenInput: string } | undefined },
  seed: string,
  sampleIndex: number,
): string {
  const parsedSeed = nonEmptyPlainText(2_048).safeParse(seed);
  if (!parsedSeed.success) throw new Error("Seed text must be 1–2,048 characters without control characters.");
  if (!Number.isSafeInteger(sampleIndex) || sampleIndex < 1 || sampleIndex > SYNTHETIC_RECIPE_MAX_COUNT) {
    throw new Error(`Sample index must be between 1 and ${SYNTHETIC_RECIPE_MAX_COUNT}.`);
  }
  const template = nonEmptyPlainText(4_096).safeParse(recipe.promptTemplate);
  if (!template.success || promptTemplateProblem(recipe.promptTemplate, recipe.repair !== undefined)) throw new Error("The recipe prompt template is invalid.");
  const rendered = recipe.promptTemplate.replace(/\{\{\s*(seed|difficulty|sampleIndex|broken)\s*\}\}/gu, (_token, key: string) => {
    if (key === "broken") return recipe.repair?.brokenInput ?? "";
    if (key === "seed") return seed;
    if (key === "difficulty") return recipe.difficulty;
    return String(sampleIndex);
  });
  if (rendered.length > 8_192 || !rendered.trim()) throw new Error("The rendered prompt must be 1–8,192 characters.");
  return rendered;
}

export function mapSyntheticTrainingRecord(
  mapping: SyntheticTrainingOutputMapping,
  prompt: string,
  response: string,
): Record<string, unknown> {
  const parsed = syntheticTrainingOutputMappingSchema.parse(mapping);
  if (!prompt.trim() || !response.trim() || response.length > SYNTHETIC_RECIPE_MAX_RESPONSE_CHARACTERS) {
    throw new Error("A training record needs a non-empty prompt and response within the saved output limit.");
  }
  if (parsed.format === "text") return { text: response };
  if (parsed.format === "completions") return { prompt, completion: response };
  return { messages: [{ role: "user", content: prompt }, { role: "assistant", content: response }] };
}

export const syntheticTrainingRecipeSaveSchema = z
  .object({
    id: recipeId.optional(),
    expectedSHA256: digest.optional(),
    recipe: syntheticTrainingRecipeDraftSchema,
  })
  .strict()
  .superRefine((request, context) => {
    if (Boolean(request.id) !== Boolean(request.expectedSHA256)) {
      context.addIssue({ code: "custom", path: ["expectedSHA256"], message: "Editing needs the saved recipe digest." });
    }
  });

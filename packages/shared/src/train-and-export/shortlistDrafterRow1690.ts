/**
 * Shortlist drafter training in Model Lab (row 1690,
 * specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md, "Model Lab job"): the request, the
 * worker's events and its provenance file as runtime-validated schemas. Pure: no filesystem, no
 * process, no UI.
 */
import { z } from "zod";

const positiveInt = z.number().int().positive();
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);

/** The Engine refuses more candidates than this (NativeShortlistHead.maximumCandidates). */
export const SHORTLIST_DRAFTER_MAX_CANDIDATES = 1024;

export const shortlistDrafterRequestSchema = z
  .strictObject({
    op: z.literal("trainDrafter"),
    /** Library model id of the local Qwen3 MLX target. */
    model: z.string().min(1).max(2048),
    /** Output folder name in the models folder. */
    name: z
      .string()
      .min(1)
      .max(80)
      .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/u, "Use letters, digits, spaces, '.', '_' and '-'."),
    /** The user's licensed JSONL of `{"prompt": ...}` or `{"messages": [...]}` rows. */
    datasetPath: z.string().min(1).max(4096).startsWith("/"),
    rank: positiveInt.max(8192).optional(),
    candidates: positiveInt.max(SHORTLIST_DRAFTER_MAX_CANDIDATES).optional(),
    window: z.number().int().min(16).max(1 << 20).optional(),
    featureLayers: z.array(z.number().int().nonnegative().max(1023)).length(3).optional(),
    selfDistill: z.boolean().optional(),
    maxNewTokens: positiveInt.max(4096).optional(),
    maxSequenceLength: z.number().int().min(16).max(32768).optional(),
    denseSteps: positiveInt.max(100_000).optional(),
    shortlistSteps: positiveInt.max(100_000).optional(),
    learningRate: z.number().gt(0).lte(0.1).optional(),
    batchTokens: positiveInt.max(1 << 20).optional(),
    trainingTimeTestSteps: z.number().int().min(1).max(4).optional(),
    seed: z.number().int().nonnegative().max(2 ** 31 - 1).optional(),
    heldOutFraction: z.number().gt(0).lt(0.5).optional(),
    maxRecords: positiveInt.max(100_000).optional(),
  })
  .superRefine((request, context) => {
    if (request.featureLayers && new Set(request.featureLayers).size !== 3) {
      context.addIssue({ code: "custom", path: ["featureLayers"], message: "The three feature layers must differ." });
    }
  });
export type ShortlistDrafterRequest = z.infer<typeof shortlistDrafterRequestSchema>;

/** The worker job file Main writes for `orvlet_train.py drafter-train` (field names are the worker's). */
export function shortlistDrafterWorkerJob(request: ShortlistDrafterRequest, paths: { modelPath: string; outputDirectory: string }) {
  const { op: _op, model: _model, name: _name, datasetPath, ...settings } = request;
  return { modelPath: paths.modelPath, dataPath: datasetPath, outputDirectory: paths.outputDirectory, ...settings };
}

/** One stdout line of the drafter worker. Unknown event names are ignored by Main. */
export const shortlistDrafterWorkerEventSchema = z.discriminatedUnion("event", [
  z.object({ event: z.literal("started"), records: z.number().int().nonnegative().optional() }),
  z.object({
    event: z.literal("progress"),
    stage: z.enum(["data", "dense", "shortlist"]),
    step: z.number().int().nonnegative().optional(),
    steps: z.number().int().positive().optional(),
    loss: z.number().finite().optional(),
    generated: z.number().int().nonnegative().optional(),
    total: z.number().int().nonnegative().optional(),
    cached: z.number().int().nonnegative().optional(),
  }),
  z.object({
    event: z.literal("dataset"),
    train: z.number().int().nonnegative(),
    heldOut: z.number().int().nonnegative(),
    trainTokens: z.number().int().nonnegative().optional(),
    heldOutTokens: z.number().int().nonnegative().optional(),
  }),
  z.object({
    event: z.literal("validation"),
    stage: z.enum(["before", "dense", "shortlist"]).or(z.string().max(32)),
    heldOutTop1Agreement: z.array(z.number().finite()).max(8).optional(),
    initialization: z.enum(["svd", "trained"]).optional(),
    recallHits: z.number().int().nonnegative().optional(),
    positions: z.number().int().nonnegative().or(z.array(z.number().int().nonnegative()).max(8)).optional(),
  }),
  z.object({ event: z.literal("stopped") }),
  z.object({ event: z.literal("completed"), outputDirectory: z.string().max(4096).optional() }),
  z.object({ event: z.literal("error"), message: z.string().max(4096) }),
]);
export type ShortlistDrafterWorkerEvent = z.infer<typeof shortlistDrafterWorkerEventSchema>;

/** A short step line for the Jobs list, or undefined for events that do not change it. */
export function shortlistDrafterStepLine(event: ShortlistDrafterWorkerEvent): string | undefined {
  switch (event.event) {
    case "progress":
      if (event.stage === "data") {
        if (event.cached !== undefined) return `Data: reused ${event.cached} generated sequences`;
        return `Data: target answered ${event.generated ?? 0} of ${event.total ?? 0} prompts`;
      }
      return `${event.stage === "dense" ? "Dense drafter" : "Shortlist head"}: step ${event.step ?? 0} of ${event.steps ?? 0}${event.loss !== undefined ? `, loss ${event.loss.toFixed(4)}` : ""}`;
    case "dataset":
      return `Data: ${event.train} training and ${event.heldOut} held-out sequences`;
    case "validation":
      if (event.stage === "shortlist" && event.recallHits !== undefined && typeof event.positions === "number") {
        return `Held-out candidate recall (${event.initialization ?? "trained"}): ${event.recallHits} of ${event.positions}`;
      }
      if (event.heldOutTop1Agreement) return `Held-out top-1 agreement (${event.stage}): ${event.heldOutTop1Agreement.map((value) => `${(value * 100).toFixed(1)}%`).join(", ")}`;
      return undefined;
    default:
      return undefined;
  }
}

const countsSchema = z.object({ hits: z.number().int().nonnegative(), positions: z.number().int().nonnegative() });

/** `orvlet-drafter-provenance.json` written by the worker next to the drafter. */
export const shortlistDrafterProvenanceSchema = z.object({
  format: z.literal("orvlet.shortlist-drafter-provenance"),
  version: z.literal(1),
  target: z.object({ path: z.string(), files: z.unknown(), unchangedAfterTraining: z.literal(true) }),
  dataset: z.object({
    path: z.string(),
    sha256,
    records: z.number().int().nonnegative(),
    trainSequences: z.number().int().nonnegative(),
    heldOutSequences: z.number().int().nonnegative(),
    trainTokens: z.number().int().nonnegative(),
    selfDistill: z.boolean(),
  }),
  hyperparameters: z.object({
    featureLayers: z.array(z.number().int().nonnegative()).length(3),
    window: positiveInt,
    rank: positiveInt,
    candidates: positiveInt,
    seed: z.number().int(),
  }).passthrough(),
  losses: z.object({ dense: z.array(z.tuple([z.number(), z.number()])), shortlist: z.array(z.tuple([z.number(), z.number()])) }),
  evaluation: z.object({ candidateRecall: z.object({ svdInitialization: countsSchema, trained: countsSchema }) }).passthrough(),
  weights: z.object({ shortlist: sha256, dense: sha256 }),
}).passthrough();
export type ShortlistDrafterProvenance = z.infer<typeof shortlistDrafterProvenanceSchema>;

/** The staged drafter's config must be Orvlet format 1 for the target the job named. */
export const shortlistDrafterConfigSchema = z.object({
  model_type: z.literal("orvlet_shortlist_drafter"),
  orvlet_drafter_format: z.literal(1),
  target: z.object({ model_type: z.literal("qwen3"), hidden_size: positiveInt, num_hidden_layers: positiveInt, vocab_size: positiveInt }),
  feature_layers: z.array(z.number().int().nonnegative()).length(3),
  shortlist: z.object({ rank: positiveInt, candidates: positiveInt.max(SHORTLIST_DRAFTER_MAX_CANDIDATES) }).nullable().optional(),
}).passthrough();

/** One line for the job summary: held-out candidate recall before and after training. */
export function shortlistDrafterSummary(provenance: ShortlistDrafterProvenance): string {
  const { svdInitialization: svd, trained } = provenance.evaluation.candidateRecall;
  const rate = (value: { hits: number; positions: number }) => (value.positions === 0 ? "n/a" : `${((value.hits / value.positions) * 100).toFixed(1)}%`);
  return `Held-out candidate recall ${trained.hits}/${trained.positions} (${rate(trained)}) after training, ${svd.hits}/${svd.positions} (${rate(svd)}) at the SVD initialization; target files unchanged.`;
}

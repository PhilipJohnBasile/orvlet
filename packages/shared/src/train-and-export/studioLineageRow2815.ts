import { z } from "zod";
import { trainingHyperparametersSchema } from "./hyperparameters.js";
import type { TrainingJob } from "./jobs.js";

/**
 * Lineage graph from data to deployed model (row 2815, specs/model-studio-lineage-row2815.md). Pure: nodes and
 * edges are derived from records Orvlet already keeps (jobs, adapter records, held-out evaluations); a
 * replayable step carries the recipe the job saved when it started, and a replay is judged against the
 * original by adapter hash (byte-identical) or held-out loss (measured-equal).
 */

export const LINEAGE_LOSS_TOLERANCE = 0.02;

export const lineageRecipeSchema = z.object({
  format: z.literal("orvlet.studio-recipe"),
  version: z.literal(1),
  jobId: z.string().max(128),
  model: z.string().min(1).max(2048),
  datasetSHA256: z.string().regex(/^[0-9a-f]{64}$/u),
  /** The saved copy of the training file the job read (legacy single-file source). */
  datasetSnapshot: z.string().max(4096).optional(),
  preparedDatasetId: z.string().uuid().optional(),
  name: z.string().max(120),
  hyperparameters: trainingHyperparametersSchema,
});
export type LineageRecipe = z.infer<typeof lineageRecipeSchema>;

export type LineageNodeKind = "model" | "data" | "run" | "adapter" | "derived" | "eval";

export interface LineageNode {
  readonly id: string;
  readonly kind: LineageNodeKind;
  readonly label: string;
  /** Named hashes this node carries (dataset, adapter weights, recipe). */
  readonly hashes: Readonly<Record<string, string>>;
  /** True when a saved recipe lets the step be re-run. */
  readonly replayable: boolean;
  readonly detail?: string;
}

export interface LineageEdge {
  readonly from: string;
  readonly to: string;
  readonly label: string;
}

export interface LineageGraph {
  readonly nodes: readonly LineageNode[];
  readonly edges: readonly LineageEdge[];
}

export interface LineageAdapterInput {
  readonly id: string;
  readonly name: string;
  readonly baseModel: string;
  readonly datasetName: string;
  readonly datasetSHA256: string;
  readonly adapterSHA256: string;
  readonly finalValidLoss: number | null;
}

export interface LineageEvaluationInput {
  readonly id: string;
  readonly adapterId?: string;
  readonly label: string;
  readonly score?: number;
}

/** SHA-256 of the canonical (sorted-key) JSON of a recipe, computed by the caller's hasher. */
export function canonicalRecipeJson(recipe: LineageRecipe): string {
  const sort = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(sort) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sort(v)])) : value;
  return JSON.stringify(sort(recipe));
}

export function buildLineageGraph(input: {
  readonly jobs: readonly TrainingJob[];
  readonly adapters: readonly LineageAdapterInput[];
  readonly evaluations: readonly LineageEvaluationInput[];
  /** Job ids that have a saved recipe. */
  readonly recipes: ReadonlySet<string>;
  readonly recipeHashes?: Readonly<Record<string, string>>;
  /** Restrict the graph to what leads to or comes from this adapter. */
  readonly focusAdapterId?: string;
}): LineageGraph {
  const nodes = new Map<string, LineageNode>();
  const edges: LineageEdge[] = [];
  const addNode = (node: LineageNode) => { if (!nodes.has(node.id)) nodes.set(node.id, node); };
  const addEdge = (from: string, to: string, label: string) => { if (nodes.has(from) && nodes.has(to) && !edges.some((edge) => edge.from === from && edge.to === to)) edges.push({ from, to, label }); };

  for (const adapter of input.adapters) {
    const job = input.jobs.find((item) => item.id === adapter.id);
    addNode({ id: `model:${adapter.baseModel}`, kind: "model", label: adapter.baseModel, hashes: {}, replayable: false });
    addNode({ id: `data:${adapter.datasetSHA256}`, kind: "data", label: adapter.datasetName, hashes: { dataset: adapter.datasetSHA256 }, replayable: false });
    if (job) {
      addNode({
        id: `run:${job.id}`,
        kind: "run",
        label: job.name,
        hashes: { ...(input.recipeHashes?.[job.id] ? { recipe: input.recipeHashes[job.id]! } : {}) },
        replayable: input.recipes.has(job.id),
        detail: job.hyperparameters ? `${job.hyperparameters.method} ${job.hyperparameters.fineTuneType}, ${job.hyperparameters.iterations} iterations, seed ${job.hyperparameters.seed}` : undefined,
      });
    }
    addNode({ id: `adapter:${adapter.id}`, kind: "adapter", label: adapter.name, hashes: { adapter: adapter.adapterSHA256 }, replayable: false, ...(adapter.finalValidLoss !== null ? { detail: `held-out loss ${adapter.finalValidLoss.toFixed(4)}` } : {}) });
    if (job) {
      addEdge(`model:${adapter.baseModel}`, `run:${job.id}`, "trained from");
      addEdge(`data:${adapter.datasetSHA256}`, `run:${job.id}`, "trained on");
      addEdge(`run:${job.id}`, `adapter:${adapter.id}`, "produced");
    } else {
      addEdge(`model:${adapter.baseModel}`, `adapter:${adapter.id}`, "adapts");
      addEdge(`data:${adapter.datasetSHA256}`, `adapter:${adapter.id}`, "trained on");
    }
  }
  // Fused, quantized, exported and palettized outputs hang off the adapter or model they came from.
  for (const job of input.jobs) {
    if (!["fuse", "gguf", "quantize", "palettize", "prune"].includes(job.kind) || job.state !== "completed") continue;
    const parent = job.adapterId && nodes.has(`adapter:${job.adapterId}`) ? `adapter:${job.adapterId}` : job.baseModel ? `model:${job.baseModel}` : undefined;
    if (parent && !nodes.has(parent)) addNode({ id: parent, kind: "model", label: job.baseModel ?? parent, hashes: {}, replayable: false });
    addNode({ id: `derived:${job.id}`, kind: "derived", label: `${job.name} (${job.kind})`, hashes: {}, replayable: false, ...(job.outputPath ? { detail: job.outputPath } : {}) });
    if (parent) addEdge(parent, `derived:${job.id}`, job.kind);
  }
  for (const evaluation of input.evaluations) {
    if (!evaluation.adapterId || !nodes.has(`adapter:${evaluation.adapterId}`)) continue;
    addNode({ id: `eval:${evaluation.id}`, kind: "eval", label: evaluation.label, hashes: {}, replayable: false, ...(evaluation.score !== undefined ? { detail: `score ${evaluation.score}` } : {}) });
    addEdge(`adapter:${evaluation.adapterId}`, `eval:${evaluation.id}`, "evaluated");
  }

  if (input.focusAdapterId) {
    const keep = new Set<string>();
    const walk = (id: string, direction: "up" | "down") => {
      if (keep.has(id) && direction === "down") return;
      keep.add(id);
      for (const edge of edges) {
        if (direction === "up" && edge.to === id) walk(edge.from, "up");
        if (direction === "down" && edge.from === id) walk(edge.to, "down");
      }
    };
    walk(`adapter:${input.focusAdapterId}`, "up");
    walk(`adapter:${input.focusAdapterId}`, "down");
    return { nodes: [...nodes.values()].filter((node) => keep.has(node.id)), edges: edges.filter((edge) => keep.has(edge.from) && keep.has(edge.to)) };
  }
  return { nodes: [...nodes.values()], edges };
}

export const replayVerdictSchema = z.object({
  originalJobId: z.string().max(128),
  replayJobId: z.string().max(128),
  verdict: z.enum(["byte-identical", "measured-equal", "differs", "failed"]),
  originalAdapterSHA256: z.string().optional(),
  replayAdapterSHA256: z.string().optional(),
  originalValidLoss: z.number().finite().nullable().optional(),
  replayValidLoss: z.number().finite().nullable().optional(),
  note: z.string().max(500),
  at: z.number(),
});
export type ReplayVerdict = z.infer<typeof replayVerdictSchema>;

/** Judges a replay: identical adapter bytes, or held-out loss within a relative tolerance, or different. */
export function judgeReplay(original: { adapterSHA256: string; finalValidLoss: number | null }, replay: { adapterSHA256: string; finalValidLoss: number | null }, tolerance = LINEAGE_LOSS_TOLERANCE): Pick<ReplayVerdict, "verdict" | "note"> {
  if (original.adapterSHA256 === replay.adapterSHA256) return { verdict: "byte-identical", note: "The replayed adapter has the same SHA-256 as the original." };
  if (original.finalValidLoss === null || replay.finalValidLoss === null) return { verdict: "differs", note: "The adapter bytes differ and a held-out loss is missing, so the runs cannot be compared." };
  const relative = Math.abs(replay.finalValidLoss - original.finalValidLoss) / Math.max(Math.abs(original.finalValidLoss), 1e-9);
  return relative <= tolerance
    ? { verdict: "measured-equal", note: `Adapter bytes differ but held-out loss agrees within ${(tolerance * 100).toFixed(0)}% (${(relative * 100).toFixed(2)}%).` }
    : { verdict: "differs", note: `Held-out loss differs by ${(relative * 100).toFixed(2)}%, more than the ${(tolerance * 100).toFixed(0)}% tolerance.` };
}

export const lineageRequestSchemas = [
  z.object({ op: z.literal("lineageGraph"), adapterId: z.string().min(1).max(128).optional() }),
  z.object({ op: z.literal("replayStep"), jobId: z.string().min(1).max(128) }),
] as const;

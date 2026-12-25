/**
 * Portable adapter bundle (specs/adapter-export-bundle-row-2639.md, row 2639). Pure: the request,
 * the manifest and CPU-verification schemas that cross the wire, and the model card text built from
 * Main's immutable adapter record. Nothing here reads a file, starts a process or owns state.
 */
import { z } from "zod";
import type { AdapterRecord } from "./protocol.js";
import { adapterSourceLabel } from "./trainingSourcesRow2737.js";

export const ADAPTER_BUNDLE_FORMAT = "orvlet.adapter-bundle";
export const ADAPTER_BUNDLE_VERSION = 1;
export const ADAPTER_BUNDLE_SUFFIX = ".orvlet-bundle";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const adapterId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);

/** Train-channel request: export one finished adapter as a verified bundle folder. */
export const adapterBundleRequestSchemas = [
  z
    .object({
      op: z.literal("exportAdapterBundle"),
      adapterId,
      /** An existing folder the user chose; the bundle is created inside it as `<adapter id>.orvlet-bundle`. */
      outputDirectory: z.string().min(1).max(4096).startsWith("/"),
      /** Off unless the user asks: the training data is never part of a bundle by default. */
      includeDataset: z.boolean().default(false),
      /** Row 2737: an adapter trained on research-only, held or unrecorded sources exports only when the user marks the bundle research-only. */
      acknowledgeResearchOnly: z.boolean().default(false),
    })
    .strict(),
] as const;

/** What the worker's `verify-bundle` command reports (one JSON line, event `bundle-verification`). */
export const adapterBundleVerificationSchema = z.strictObject({
  version: z.literal(1),
  /** Always the CPU device; a worker that could not select it fails instead of reporting. */
  device: z.literal("cpu"),
  adapterLayers: z.number().int().positive(),
  prompt: z.string().min(1).max(1_000),
  promptSHA256: sha256,
  answer: z.string().min(1).max(400),
  answerTokens: z.number().int().positive(),
  seconds: z.number().nonnegative(),
  logitsFinite: z.literal(true),
});
export type AdapterBundleVerification = z.infer<typeof adapterBundleVerificationSchema>;

export const adapterBundleFileRoleSchema = z.enum(["adapter-weights", "adapter-config", "adapter-record", "model-card", "run-settings", "verification", "dataset"]);

export const adapterBundleManifestSchema = z.strictObject({
  format: z.literal(ADAPTER_BUNDLE_FORMAT),
  version: z.literal(ADAPTER_BUNDLE_VERSION),
  createdAt: z.number(),
  adapter: z.strictObject({
    id: adapterId,
    name: z.string().max(120),
    baseModel: z.string().min(1).max(256),
    adapterSHA256: sha256,
  }),
  /** True only when the user asked for the training data; the manifest lists those files with role `dataset`. */
  datasetIncluded: z.boolean(),
  /** Row 2737: the label from the adapter's source ledger; a research-only bundle was exported on the user's explicit say-so. */
  sourceLabel: z.enum(["shippable", "research-only"]).optional(),
  verification: adapterBundleVerificationSchema,
  files: z
    .array(
      z.strictObject({
        path: z.string().min(1).max(256),
        role: adapterBundleFileRoleSchema,
        bytes: z.number().int().nonnegative(),
        sha256,
      }),
    )
    .min(1)
    .max(64),
});
export type AdapterBundleManifest = z.infer<typeof adapterBundleManifestSchema>;

/** What `exportAdapterBundle` returns to the Train tab. */
export interface AdapterBundleResult {
  readonly path: string;
  readonly files: number;
  readonly bytes: number;
  readonly datasetIncluded: boolean;
  readonly verification: AdapterBundleVerification;
}

/** Settings of the run that produced the adapter. Metrics and the dataset's identity, never its content. */
export function adapterBundleRunSettings(record: AdapterRecord) {
  return {
    format: "orvlet.adapter-run-settings",
    version: 1,
    adapterId: record.id,
    baseModel: record.baseModel,
    hyperparameters: record.hyperparameters,
    iterations: record.iterations,
    dataset: {
      name: record.datasetName,
      sha256: record.datasetSHA256,
      trainExamples: record.trainExamples,
      validExamples: record.validExamples,
      ...(record.trainTokens !== undefined ? { trainTokens: record.trainTokens } : {}),
    },
    metrics: {
      finalTrainLoss: record.finalTrainLoss,
      finalValidLoss: record.finalValidLoss,
      peakMemoryBytes: record.peakMemoryBytes,
      trainedSeconds: record.trainedSeconds,
      tokensPerSecond: record.tokensPerSecond,
    },
    environment: { mlxLm: record.mlxLm, python: record.python },
    trainedAt: record.createdAt,
  } as const;
}

function cell(value: unknown): string {
  return String(value).replace(/\|/gu, "\\|").replace(/\s+/gu, " ").trim();
}

function loss(value: number | null): string {
  return value === null ? "not recorded" : value.toFixed(4);
}

/**
 * The bundle's `MODEL_CARD.md`: what the adapter is, what it was trained with (identity and counts of
 * the data, not the data), how it was checked, and how to use it. `baseModelLicense` is the license
 * text the Model library holds for the base model, if any; the adapter inherits that model's terms.
 */
export function buildAdapterModelCard(input: {
  record: AdapterRecord;
  baseModelName: string;
  baseModelLicense: string | null;
  verification: AdapterBundleVerification;
  datasetIncluded: boolean;
}): string {
  const { record, verification } = input;
  const h = record.hyperparameters;
  const lines = [
    `# ${record.name}`,
    "",
    `A ${h.fineTuneType.toUpperCase()} adapter for \`${record.baseModel}\` (${input.baseModelName}), trained locally with Orvlet (method: ${h.method}).`,
    "It is not a full model: it must be loaded on top of the base model it names.",
    "",
    "## Base model and license",
    "",
    `- Base model: \`${record.baseModel}\` (${input.baseModelName})`,
    `- Base model license: ${input.baseModelLicense ?? "not recorded in the Model library"}`,
    "- The adapter is a derivative of the base model. Use and share it under the base model's terms.",
    "",
    "## Training run",
    "",
    "| Setting | Value |",
    "| --- | --- |",
    `| Method | ${cell(h.method)} |`,
    `| Adapter type | ${cell(h.fineTuneType)} |`,
    `| Optimizer | ${cell(h.optimizer)} |`,
    `| Rank / scale / dropout | ${cell(h.rank)} / ${cell(h.scale)} / ${cell(h.dropout)} |`,
    `| Layers | ${cell(h.numLayers === -1 ? "all" : `last ${h.numLayers}`)} |`,
    `| Iterations | ${cell(record.iterations)} of ${cell(h.iterations)} planned |`,
    `| Batch size | ${cell(h.batchSize)} |`,
    `| Learning rate | ${cell(h.learningRate)} |`,
    `| Max sequence length | ${cell(h.maxSequenceLength)} |`,
    `| Seed | ${cell(h.seed)} |`,
    `| Final training loss | ${loss(record.finalTrainLoss)} |`,
    `| Final validation loss | ${loss(record.finalValidLoss)} |`,
    `| mlx-lm / Python | ${cell(record.mlxLm ?? "unknown")} / ${cell(record.python ?? "unknown")} |`,
    "",
    "The full settings are in `run-settings.json`.",
    "",
    "## Training data",
    "",
    `- Dataset: ${cell(record.datasetName)} (SHA-256 \`${record.datasetSHA256}\`)`,
    `- Examples: ${record.trainExamples} training, ${record.validExamples} validation`,
    input.datasetIncluded
      ? "- The training split files are included in this bundle under `dataset/` because the exporter asked for them."
      : "- The training data is **not** included in this bundle. Only its name, digest and counts are recorded.",
    "",
    "## Training sources",
    "",
    ...(record.trainingSources && record.trainingSources.length > 0
      ? [
          `- Label: **${adapterSourceLabel(record.trainingSources).label}**${adapterSourceLabel(record.trainingSources).label === "research-only" ? " (not cleared for shipping as a product)" : ""}`,
          ...record.trainingSources.map((source) => `- ${cell(source.id)}: ${cell(source.license)}; lane ${source.lane}; provenance: ${cell(source.provenance)}`),
        ]
      : ["- No training sources were recorded for this adapter, so it is labelled **research-only**."]),
    "",
    "## Check before export",
    "",
    `- Loaded on the **CPU** with the base model, ${verification.adapterLayers} adapter layers attached, non-zero adapter weights, finite outputs.`,
    `- Fixed prompt: "${verification.prompt}" (SHA-256 \`${verification.promptSHA256}\`)`,
    `- Greedy answer (${verification.answerTokens} tokens): "${cell(verification.answer)}"`,
    "- This shows the adapter loads and the model still answers. It is not a quality evaluation.",
    "",
    "## Use",
    "",
    "- Orvlet: copy `adapter/` into the adapters folder (keeping its folder name) and use **Try in engine** on the base model.",
    "- mlx-lm: `mlx_lm.generate --model <base model> --adapter-path adapter/`.",
    `- Integrity: \`adapter/adapters.safetensors\` has SHA-256 \`${record.adapterSHA256}\`; \`bundle.json\` lists every file's digest.`,
    "",
    "## Limits",
    "",
    "- Trained on a small, user-supplied dataset; it may repeat, mis-state or reflect that data's biases.",
    "- Quality was not measured by this export. Evaluate it on your own held-out data before relying on it.",
    "",
  ];
  if (record.decision) {
    lines.splice(
      lines.indexOf("## Check before export"),
      0,
      "## Decision-training receipt",
      "",
      `- Objective: ${cell(record.decision.objective)}, prompt revision ${cell(record.decision.promptRevision)}`,
      `- Label source: ${cell(record.decision.provenance.labelSource)} (owner: ${cell(record.decision.provenance.labelOwner)})`,
      "",
    );
  }
  return `${lines.join("\n")}\n`;
}

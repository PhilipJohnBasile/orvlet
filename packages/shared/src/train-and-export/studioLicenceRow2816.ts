import { z } from "zod";
import type { OrvletEngineLicense } from "../orvlet-engine.js";
import type { TrainingHyperparameters } from "./hyperparameters.js";

/**
 * Model card and licence-inheritance check for derived models (row 2816, specs/model-studio-licence-row2816.md).
 * A derived model (an adapter, or a fused, quantized or exported build of one) inherits its parent's terms. The
 * user states the intended use once; creating or exporting a derived model is refused when a parent's licence
 * forbids that use and warned when the terms need care. Pure.
 */

type Measured = { readonly status: "measured"; readonly value: number } | { readonly status: "missing"; readonly reason: string };
/** The fields of a TrainingEvaluationReport the model card reads, kept local so this module stays out of the protocol import cycle. */
interface EvaluationReportLines {
  readonly metric: { readonly label: string; readonly unit: string };
  readonly evaluation: { readonly split: string; readonly evaluatedRows: number };
  readonly measurements: { readonly baseModel: Measured; readonly trainedAdapter: Measured };
}

export const LICENCE_USES = ["personal", "internal", "redistribute", "commercial"] as const;
export type LicenceUse = (typeof LICENCE_USES)[number];
export const licenceUseSchema = z.enum(LICENCE_USES);

export const USE_LABEL: Record<LicenceUse, string> = {
  personal: "Personal use",
  internal: "Internal use in my organisation",
  redistribute: "Sharing the model with others",
  commercial: "Commercial use",
};

export type LicenceOutcome = "allow" | "warn" | "block";

export interface LicenceVerdict {
  readonly outcome: LicenceOutcome;
  readonly use: LicenceUse;
  readonly parent: string;
  readonly licence: string;
  readonly reason: string;
}

const describe = (license: OrvletEngineLicense | null | undefined): string => (license ? license.name ?? license.id ?? `${license.category} licence` : "no licence recorded");

/** Decides one parent's licence against the intended use. */
export function checkLicence(parent: string, license: OrvletEngineLicense | null | undefined, use: LicenceUse): LicenceVerdict {
  const base = { use, parent, licence: describe(license) };
  const category = license?.category ?? "unknown";
  const verdict = (outcome: LicenceOutcome, reason: string): LicenceVerdict => ({ ...base, outcome, reason });
  switch (category) {
    case "permissive":
      return use === "redistribute" || use === "commercial" ? verdict("allow", "Permissive terms: keep the licence text and notices with the model.") : verdict("allow", "Permissive terms allow this use.");
    case "copyleft":
      return use === "redistribute" || use === "commercial"
        ? verdict("warn", "Copyleft terms: a shared or sold derivative must carry the same terms and its source or weights obligations; read the licence first.")
        : verdict("allow", "Copyleft terms do not restrict personal or internal use.");
    case "non-commercial":
      return use === "commercial"
        ? verdict("block", "The parent's licence is non-commercial, so a derived model cannot be used commercially.")
        : use === "redistribute"
          ? verdict("warn", "The parent's licence is non-commercial: share the model only for non-commercial use and keep the licence.")
          : verdict("allow", "Non-commercial terms allow this use.");
    case "restrictive":
      return use === "redistribute"
        ? verdict("block", "The parent's licence restricts redistribution, so a derived model cannot be shared.")
        : use === "commercial"
          ? verdict("warn", "The parent's licence is restrictive: check its commercial-use conditions before relying on this model.")
          : verdict("warn", "The parent's licence is restrictive: check its use conditions.");
    default:
      return use === "redistribute" || use === "commercial"
        ? verdict("block", "The parent's licence is not recorded, so Orvlet cannot confirm that sharing or selling a derived model is allowed.")
        : verdict("warn", "The parent's licence is not recorded; confirm that this use is allowed.");
  }
}

/** The worst verdict across parents (block over warn over allow). */
export function worstLicenceVerdict(verdicts: readonly LicenceVerdict[]): LicenceVerdict | undefined {
  const rank: Record<LicenceOutcome, number> = { allow: 0, warn: 1, block: 2 };
  return verdicts.reduce<LicenceVerdict | undefined>((worst, item) => (!worst || rank[item.outcome] > rank[worst.outcome] ? item : worst), undefined);
}

export class LicenceBlockedError extends Error {
  constructor(readonly verdict: LicenceVerdict, action: string) {
    super(`${action} is blocked: ${verdict.reason} (${verdict.parent}, ${verdict.licence}; intended use: ${USE_LABEL[verdict.use].toLowerCase()}). Change the intended use in Model Studio if that is wrong.`);
  }
}

const cell = (value: string | number) => String(value).replace(/\|/gu, "\\|").replace(/\s+/gu, " ").trim();
const num = (value: number | null | undefined, digits = 4) => (value === null || value === undefined ? "not measured" : value.toFixed(digits));

export interface DerivedModelCardInput {
  readonly record: {
    readonly name: string;
    readonly baseModel: string;
    readonly datasetName: string;
    readonly datasetSHA256: string;
    readonly trainExamples: number;
    readonly validExamples: number;
    readonly hyperparameters: TrainingHyperparameters;
    readonly iterations: number;
    readonly finalTrainLoss: number | null;
    readonly finalValidLoss: number | null;
    readonly adapterSHA256: string;
  };
  readonly baseModelName: string;
  readonly license: OrvletEngineLicense | null | undefined;
  readonly use: LicenceUse;
  readonly reports: readonly EvaluationReportLines[];
  /** Held-out measurements recorded against this artifact elsewhere (registry evaluations). */
  readonly measurements: readonly { readonly label: string; readonly value?: number }[];
  /** Standard benchmark lines saved beside the card (row 2818). */
  readonly benchmarks?: readonly string[];
  /** Outputs derived from the adapter (fused, quantized, exported). */
  readonly derived: readonly { readonly name: string; readonly kind: string }[];
  readonly generatedAt: number;
}

/** The Studio card for a derived model: parents, data sources, recipe and measured scores, with the licence verdict. (Distinct from the lineage record's `buildDerivedModelCard`.) */
export function buildStudioDerivedModelCard(input: DerivedModelCardInput): { markdown: string; verdict: LicenceVerdict } {
  const { record } = input;
  const h = record.hyperparameters;
  const verdict = checkLicence(record.baseModel, input.license, input.use);
  const lines = [
    `# ${record.name}`,
    "",
    `A ${h.fineTuneType.toUpperCase()} derivative of \`${record.baseModel}\` (${input.baseModelName}), trained locally with Orvlet (${h.method}).`,
    `Card generated ${new Date(input.generatedAt).toISOString()}; every figure below comes from this model's own records.`,
    "",
    "## Parents and licence",
    "",
    `- Parent model: \`${record.baseModel}\` (${input.baseModelName}); licence: ${cell(verdict.licence)}`,
    `- Licence check for ${USE_LABEL[input.use].toLowerCase()}: **${verdict.outcome.toUpperCase()}** — ${verdict.reason}`,
    "- A derived model inherits its parents' terms.",
    "",
    "## Data sources",
    "",
    `- ${cell(record.datasetName)} (SHA-256 \`${record.datasetSHA256}\`): ${record.trainExamples} training and ${record.validExamples} validation examples`,
    "",
    "## Recipe",
    "",
    "| Setting | Value |",
    "| --- | --- |",
    `| Method | ${cell(h.method)} |`,
    `| Adapter type / optimizer | ${cell(h.fineTuneType)} / ${cell(h.optimizer)} |`,
    `| Rank / scale / dropout | ${cell(h.rank)} / ${cell(h.scale)} / ${cell(h.dropout)} |`,
    `| Iterations | ${cell(record.iterations)} of ${cell(h.iterations)} planned |`,
    `| Batch size / learning rate | ${cell(h.batchSize)} / ${cell(h.learningRate)} |`,
    `| Max sequence length | ${cell(h.maxSequenceLength)} |`,
    `| Seed | ${cell(h.seed)} |`,
    `| Adapter weights SHA-256 | \`${record.adapterSHA256}\` |`,
    "",
    "## Measured scores",
    "",
    `- Final training loss: ${num(record.finalTrainLoss)}; final held-out loss: ${num(record.finalValidLoss)}`,
  ];
  for (const report of input.reports) {
    const base = report.measurements.baseModel;
    const adapter = report.measurements.trainedAdapter;
    lines.push(
      `- ${cell(report.metric.label)} (${report.evaluation.split}, ${report.evaluation.evaluatedRows} rows): base ${base.status === "measured" ? base.value.toFixed(4) : "not measured"}, adapter ${adapter.status === "measured" ? adapter.value.toFixed(4) : "not measured"} ${report.metric.unit}`,
    );
  }
  for (const measurement of input.measurements) lines.push(`- ${cell(measurement.label)}: ${measurement.value !== undefined ? measurement.value : "not measured"}`);
  for (const line of input.benchmarks ?? []) lines.push(`- ${cell(line)}`);
  if (input.reports.length === 0 && input.measurements.length === 0 && !(input.benchmarks ?? []).length) lines.push("- No paired held-out evaluation has been recorded for this model yet.");
  if (input.derived.length) {
    lines.push("", "## Derived builds", "", ...input.derived.map((item) => `- ${cell(item.name)} (${cell(item.kind)})`));
  }
  lines.push("", "## Limits", "", "- Trained on a small, user-supplied dataset; evaluate it on your own held-out data before relying on it.", "");
  return { markdown: `${lines.join("\n")}\n`, verdict };
}

export const licenceSettingsSchema = z.object({ use: licenceUseSchema });
export const licenceRequestSchemas = [
  z.object({ op: z.literal("getLicenceUse") }),
  z.object({ op: z.literal("setLicenceUse"), use: licenceUseSchema }),
  z.object({ op: z.literal("modelCard"), adapterId: z.string().min(1).max(128) }),
] as const;

/**
 * Derived-model lineage, licence check and generated model card (rows 2815 and 2816,
 * specs/model-lineage-and-card-rows-2815-2816.md). Pure: no IO. Main writes the record next to a
 * derived model (`.orvlet-lineage.json`) and the card (`.orvlet-model-card.md`); both files are
 * excluded from the model tree hash.
 */
import { z } from "zod";

export const MODEL_LINEAGE_FILE = ".orvlet-lineage.json";
export const MODEL_CARD_FILE = ".orvlet-model-card.md";
export const MODEL_LINEAGE_MAX_NODES = 256;

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);
const nodeIdSchema = z.string().min(1).max(160);

export const lineageNodeKindSchema = z.enum(["base", "data", "train", "merge", "quantize", "convert", "prune", "export", "evaluate"]);
export type LineageNodeKind = z.infer<typeof lineageNodeKindSchema>;

const recipeValueSchema = z.union([z.string().max(4096), z.number().finite(), z.boolean(), z.null()]);
export type LineageRecipe = Record<string, string | number | boolean | null>;

export const lineageScoreSchema = z.strictObject({
  metric: z.string().min(1).max(120),
  subject: z.string().min(1).max(160),
  value: z.number().finite().nullable(),
  unit: z.string().max(40),
  reason: z.string().max(512).nullable(),
});
export type LineageScore = z.infer<typeof lineageScoreSchema>;

export const lineageNodeSchema = z.strictObject({
  id: nodeIdSchema,
  kind: lineageNodeKindSchema,
  label: z.string().min(1).max(200),
  /** What was run: the request op and its parameters, enough to rebuild the request. */
  recipe: z.record(z.string().min(1).max(64), recipeValueSchema).refine((value) => Object.keys(value).length <= 32, "A recipe has at most 32 entries."),
  parents: z.array(nodeIdSchema).max(8),
  /** SHA-256 of what this step produced; null with a reason when it could not be hashed. */
  sha256: sha256Schema.nullable(),
  hashReason: z.string().max(256).nullable(),
  createdAt: z.string().min(1).max(40),
  scores: z.array(lineageScoreSchema).max(16),
});
export type LineageNode = z.infer<typeof lineageNodeSchema>;

export const lineageLicenseSchema = z.strictObject({
  id: z.string().max(256).nullable(),
  name: z.string().max(256).nullable(),
  link: z.string().max(2048).nullable(),
  category: z.enum(["permissive", "copyleft", "non-commercial", "restrictive", "unknown"]),
  summary: z.string().max(1024),
});
export type LineageLicense = z.infer<typeof lineageLicenseSchema>;

export const licenseFindingSchema = z.strictObject({
  parent: z.string().max(2048),
  licenseId: z.string().max(256).nullable(),
  category: lineageLicenseSchema.shape.category.nullable(),
  severity: z.enum(["block", "warn"]),
  /** A block the user may acknowledge (they hold the rights); false for "no derivative works". */
  overridable: z.boolean(),
  acknowledgeKey: z.string().max(2400),
  acknowledged: z.boolean(),
  message: z.string().max(1024),
});
export type LicenseFinding = z.infer<typeof licenseFindingSchema>;

export const derivationLicenseCheckSchema = z.strictObject({
  use: z.enum(["create", "export"]),
  verdict: z.enum(["allow", "warn", "block"]),
  findings: z.array(licenseFindingSchema).max(32),
});
export type DerivationLicenseCheck = z.infer<typeof derivationLicenseCheckSchema>;
export type DerivationUse = DerivationLicenseCheck["use"];

export const modelLineageSchema = z
  .strictObject({
    format: z.literal("orvlet.model-lineage"),
    version: z.literal(1),
    model: z.string().min(1).max(256),
    head: nodeIdSchema,
    nodes: z.array(lineageNodeSchema).min(1).max(MODEL_LINEAGE_MAX_NODES),
    parentModels: z
      .array(z.strictObject({ id: z.string().min(1).max(2048), nodeId: nodeIdSchema, license: lineageLicenseSchema.nullable() }))
      .max(8),
    dataSources: z.array(z.strictObject({ name: z.string().max(512), sha256: sha256Schema, nodeId: nodeIdSchema })).max(32),
    licenseCheck: derivationLicenseCheckSchema.nullable(),
    createdAt: z.string().min(1).max(40),
  })
  .superRefine((lineage, context) => {
    const seen = new Set<string>();
    lineage.nodes.forEach((node, index) => {
      if (seen.has(node.id)) context.addIssue({ code: "custom", path: ["nodes", index, "id"], message: "Node ids are unique." });
      for (const parent of node.parents) {
        if (!seen.has(parent)) context.addIssue({ code: "custom", path: ["nodes", index, "parents"], message: "A parent must be an earlier node." });
      }
      seen.add(node.id);
    });
    if (!seen.has(lineage.head)) context.addIssue({ code: "custom", path: ["head"], message: "The head is not a node." });
  });
export type ModelLineage = z.infer<typeof modelLineageSchema>;

/** Stable JSON: keys sorted at every level. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** FNV-1a pair over text: a short, dependency-free node-id suffix (ids need to be stable, not secret). */
function shortDigest(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ text.length;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ (code + index), 0x85ebca6b) >>> 0;
  }
  return `${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`;
}

/** A node id from what the node is: the same step on the same inputs gets the same id. */
export function lineageNodeId(kind: LineageNodeKind, recipe: LineageRecipe, parents: readonly string[], sha256: string | null): string {
  return `${kind}-${shortDigest(canonicalJson({ kind, recipe, parents, sha256 }))}`;
}

// ── Licence check (row 2816) ──

export interface ParentLicenseInput {
  readonly id: string;
  readonly license: {
    readonly id?: string | null | undefined;
    readonly category: LineageLicense["category"];
    readonly summary?: string | undefined;
  } | null | undefined;
}

export function licenseAcknowledgeKey(parentId: string, licenseId: string | null | undefined): string {
  return `${parentId}|${licenseId ?? "none"}`;
}

const NO_DERIVATIVES = /(^|[-_.\s])nd([-_.\s]|$)|no[-_ ]?deriv/iu;

/**
 * What the parents' licences allow for creating a derived model in the Library or exporting it.
 * Block: a "no derivative works" licence (never overridable) and a restrictive licence (the user may
 * acknowledge they hold the rights). Warn: non-commercial, unknown or missing, and copyleft on export.
 */
export function assessDerivationLicense(
  parents: readonly ParentLicenseInput[],
  use: DerivationUse,
  acknowledged: readonly string[] = [],
): DerivationLicenseCheck {
  const findings: LicenseFinding[] = [];
  for (const parent of parents) {
    const license = parent.license;
    const licenseId = license?.id ?? null;
    const key = licenseAcknowledgeKey(parent.id, licenseId);
    const done = acknowledged.includes(key);
    const named = `${parent.id} (${licenseId ?? "no licence id"})`;
    const add = (severity: "block" | "warn", overridable: boolean, message: string) =>
      findings.push({ parent: parent.id, licenseId, category: license?.category ?? null, severity, overridable, acknowledgeKey: key, acknowledged: severity === "block" && overridable && done, message });
    if (!license || license.category === "unknown") {
      add("warn", false, `${named} has no known licence record; check that its licence allows ${use === "export" ? "exporting" : "deriving"} before you share the result.`);
      continue;
    }
    if (licenseId && NO_DERIVATIVES.test(licenseId)) {
      add("block", false, `${named} forbids derivative works, so a derived model cannot be ${use === "export" ? "exported" : "created"} from it.`);
      continue;
    }
    if (license.category === "restrictive") {
      add("block", true, `${named} is a restrictive licence${license.summary ? `: ${license.summary}` : ""}. Acknowledge that you hold the rights to derive from it to continue.`);
    } else if (license.category === "non-commercial") {
      add("warn", false, `${named} allows non-commercial use only; the derived model inherits that limit.`);
    } else if (license.category === "copyleft" && use === "export") {
      add("warn", false, `${named} is a copyleft licence; sharing the exported model carries its share-alike and attribution terms.`);
    }
  }
  const blocked = findings.some((finding) => finding.severity === "block" && !finding.acknowledged);
  return { use, verdict: blocked ? "block" : findings.length ? "warn" : "allow", findings };
}

/** The error text for a blocked check (English, names every blocking finding). */
export function derivationLicenseError(check: DerivationLicenseCheck): string {
  const blocking = check.findings.filter((finding) => finding.severity === "block" && !finding.acknowledged);
  return blocking.map((finding) => finding.message).join(" ");
}

// ── Graph (row 2815) ──

export interface LineageGraph {
  readonly nodes: readonly (LineageNode & { readonly depth: number })[];
  readonly edges: readonly { readonly from: string; readonly to: string }[];
}

/** Nodes with their depth from the roots, and parent-to-child edges, for drawing. */
export function lineageGraph(lineage: ModelLineage): LineageGraph {
  const depth = new Map<string, number>();
  const edges: { from: string; to: string }[] = [];
  for (const node of lineage.nodes) {
    depth.set(node.id, node.parents.length ? 1 + Math.max(...node.parents.map((parent) => depth.get(parent) ?? 0)) : 0);
    for (const parent of node.parents) edges.push({ from: parent, to: node.id });
  }
  return { nodes: lineage.nodes.map((node) => ({ ...node, depth: depth.get(node.id) ?? 0 })), edges };
}

// ── Replay (row 2815) ──

export type ReplayExpectation = "byte-identical" | "measured-equal";

export interface LineageReplayPlan {
  readonly nodeId: string;
  readonly replayable: boolean;
  readonly reason: string | null;
  /** The training request to run (without its `name`), when replayable. */
  readonly request: Record<string, unknown> | null;
  /** Inputs the user must supply again (the recorded hash is checked before anything runs). */
  readonly needs: readonly ("recipePath" | "datasetPath" | "sourceModel")[];
  readonly expectation: ReplayExpectation | null;
}

function recipeText(node: LineageNode, key: string): string | undefined {
  const value = node.recipe[key];
  return typeof value === "string" && value ? value : undefined;
}
function recipeNumber(node: LineageNode, key: string): number | undefined {
  const value = node.recipe[key];
  return typeof value === "number" ? value : undefined;
}

function none(nodeId: string, reason: string): LineageReplayPlan {
  return { nodeId, replayable: false, reason, request: null, needs: [], expectation: null };
}

/** The request that reruns one recorded step from its recipe. Steps whose inputs were not kept say so. */
export function lineageReplayPlan(lineage: ModelLineage, nodeId: string): LineageReplayPlan {
  const node = lineage.nodes.find((item) => item.id === nodeId);
  if (!node) return none(nodeId, "This step is not in the lineage.");
  const op = recipeText(node, "op");
  // The Library id of the step's source model is part of its recipe.
  const sourceModel = recipeText(node, "model");
  switch (op) {
    case "quantizeMlx": {
      const bits = recipeNumber(node, "bits");
      if (!sourceModel || bits === undefined) return none(nodeId, "The source model or bit width was not recorded.");
      const groupSize = recipeNumber(node, "groupSize");
      const method = recipeText(node, "method");
      const oqLevel = recipeText(node, "oqLevel");
      const jangProfile = recipeText(node, "jangProfile");
      return {
        nodeId, replayable: true, reason: null, needs: [], expectation: "byte-identical",
        request: { op, model: sourceModel, bits, ...(groupSize !== undefined ? { groupSize } : {}), ...(method ? { method } : {}), ...(oqLevel ? { oqLevel } : {}), ...(jangProfile ? { jangProfile } : {}) },
      };
    }
    case "convertGgufToMlx": {
      const bits = recipeNumber(node, "bits");
      if (!sourceModel || (bits !== 4 && bits !== 8)) return none(nodeId, "The source model or bit width was not recorded.");
      return { nodeId, replayable: true, reason: null, needs: [], expectation: "byte-identical", request: { op, model: sourceModel, bits } };
    }
    case "quantizeMlxRecipe": {
      if (!recipeText(node, "recipeSha256")) return none(nodeId, "The recipe digest was not recorded.");
      return {
        nodeId, replayable: true, reason: null, needs: ["recipePath"], expectation: "byte-identical",
        request: { op, ...(sourceModel ? { model: sourceModel } : {}) },
      };
    }
    case "exportGguf": {
      const quantization = recipeText(node, "quantization");
      const adapterId = recipeText(node, "adapterId");
      if (!quantization || (!adapterId && !sourceModel)) return none(nodeId, "The source or quantization type was not recorded.");
      return { nodeId, replayable: true, reason: null, needs: [], expectation: "byte-identical", request: { op, quantization, ...(adapterId ? { adapterId } : { model: sourceModel }) } };
    }
    case "fuse": {
      const adapterId = recipeText(node, "adapterId");
      if (!adapterId) return none(nodeId, "The adapter was not recorded.");
      return { nodeId, replayable: true, reason: null, needs: [], expectation: "byte-identical", request: { op, adapterId } };
    }
    case "startTraining": {
      const hyperparameters = recipeText(node, "hyperparameters");
      const base = recipeText(node, "baseModel");
      if (!hyperparameters || !base || !node.sha256) return none(nodeId, "The training settings were not recorded.");
      return {
        nodeId, replayable: true, reason: null, needs: ["datasetPath"], expectation: "measured-equal",
        request: { op, model: base, hyperparameters: JSON.parse(hyperparameters) as unknown },
      };
    }
    default:
      return none(nodeId, op ? `A ${op} step cannot be replayed from its recipe.` : "This step records no recipe to replay.");
  }
}

export type LineageReplayResult = "byte-identical" | "measured-equal" | "different" | "unverifiable";

export interface LineageReplayVerdict {
  readonly nodeId: string;
  readonly result: LineageReplayResult;
  readonly expectedSha256: string | null;
  readonly actualSha256: string | null;
  readonly comparedScores: number;
  readonly message: string;
}

/** Relative tolerance for "measured-equal": scores that agree to this fraction count as equal. */
export const LINEAGE_SCORE_TOLERANCE = 1e-3;

/** Byte-identical when the hashes match; measured-equal when every shared score agrees; otherwise different. */
export function compareLineageReplay(input: {
  nodeId: string;
  expectedSha256: string | null;
  actualSha256: string | null;
  expectedScores: readonly LineageScore[];
  actualScores: readonly LineageScore[];
}): LineageReplayVerdict {
  const base = { nodeId: input.nodeId, expectedSha256: input.expectedSha256, actualSha256: input.actualSha256 };
  if (input.expectedSha256 && input.actualSha256 && input.expectedSha256 === input.actualSha256) {
    return { ...base, result: "byte-identical", comparedScores: 0, message: "The replayed output is byte-identical to the recorded one." };
  }
  const pairs = input.expectedScores.flatMap((expected) => {
    const actual = input.actualScores.find((item) => item.metric === expected.metric && item.subject === expected.subject);
    return expected.value !== null && actual?.value !== null && actual?.value !== undefined ? [[expected.value, actual.value] as const] : [];
  });
  if (!pairs.length) {
    return {
      ...base, result: input.expectedSha256 && input.actualSha256 ? "different" : "unverifiable", comparedScores: 0,
      message: input.expectedSha256 && input.actualSha256 ? "The hashes differ and no scores were measured on both sides to compare." : "A hash or the scores needed for the comparison are missing.",
    };
  }
  const equal = pairs.every(([a, b]) => Math.abs(a - b) <= LINEAGE_SCORE_TOLERANCE * Math.max(Math.abs(a), Math.abs(b), 1e-12));
  return {
    ...base, result: equal ? "measured-equal" : "different", comparedScores: pairs.length,
    message: equal ? `The bytes differ but ${pairs.length} measured score(s) agree within ${LINEAGE_SCORE_TOLERANCE * 100}%.` : "The hashes differ and the measured scores disagree.",
  };
}

// ── Card (row 2816) ──

function cell(text: string): string {
  return text.replace(/[|\r\n]+/gu, " ").trim();
}

function recipeLine(recipe: LineageRecipe): string {
  const parts = Object.entries(recipe).filter(([key, value]) => key !== "hyperparameters" && value !== null).map(([key, value]) => `${key}=${String(value).slice(0, 80)}`);
  return parts.length ? parts.join(", ") : "no parameters";
}

/** The card for a derived model: parents, data sources, recipes, measured scores and the licence check. */
export function buildDerivedModelCard(lineage: ModelLineage): string {
  const lines: string[] = [`# ${cell(lineage.model)}`, "", `A derived model created by Orvlet on ${lineage.createdAt}. This card was generated from the model's lineage record and lists only what was recorded.`, ""];
  lines.push("## Parent models", "");
  if (lineage.parentModels.length) {
    lines.push("| Model | Licence | Category | Summary |", "| --- | --- | --- | --- |");
    for (const parent of lineage.parentModels) {
      const license = parent.license;
      lines.push(`| ${cell(parent.id)} | ${cell(license?.name ?? license?.id ?? "unknown")}${license?.link ? ` (${cell(license.link)})` : ""} | ${license?.category ?? "unknown"} | ${cell(license?.summary || "none recorded")} |`);
    }
  } else lines.push("No parent model was recorded.");
  lines.push("", "## Data sources", "");
  if (lineage.dataSources.length) for (const data of lineage.dataSources) lines.push(`- ${cell(data.name)} (SHA-256 ${data.sha256})`);
  else lines.push("No training data was used by the recorded steps.");
  lines.push("", "## Recipes", "");
  lineage.nodes.filter((node) => node.kind !== "base" && node.kind !== "data").forEach((node, index) => {
    lines.push(`${index + 1}. ${node.kind}: ${cell(node.label)} (${recipeLine(node.recipe)})${node.sha256 ? `, output SHA-256 ${node.sha256}` : ""}`);
  });
  lines.push("", "## Measured scores", "");
  const scores = lineage.nodes.flatMap((node) => node.scores.map((score) => ({ node, score })));
  if (scores.length) {
    lines.push("| Subject | Metric | Value | Unit |", "| --- | --- | --- | --- |");
    for (const { score } of scores) lines.push(`| ${cell(score.subject)} | ${cell(score.metric)} | ${score.value === null ? `not measured (${cell(score.reason ?? "no reason recorded")})` : score.value} | ${cell(score.unit)} |`);
  } else lines.push("No scores were measured for this model.");
  lines.push("", "## Licence check", "");
  const check = lineage.licenseCheck;
  if (!check) lines.push("No licence check was recorded.");
  else {
    lines.push(`Result when this model was created: ${check.verdict}.`);
    for (const finding of check.findings) lines.push(`- ${finding.severity}${finding.acknowledged ? " (acknowledged by the user)" : ""}: ${finding.message}`);
  }
  lines.push("", "This model is governed by the licences of its parents; Orvlet does not relicense it.", "");
  return lines.join("\n");
}

/** What Main returns for `modelLineage`: the record, its graph, the generated card and a replay plan per step. */
export interface ModelLineageView {
  readonly model: string;
  readonly status: "recorded" | "none";
  readonly lineage?: ModelLineage;
  readonly graph?: LineageGraph;
  readonly card?: string;
  readonly replay?: readonly LineageReplayPlan[];
  /** The older `.orvlet-model.json` record, when no lineage was written. */
  readonly legacyDerivedFrom?: unknown;
}

export interface LineageReplayOutcome extends LineageReplayVerdict {
  /** False when the original model no longer matches the hash recorded for it; null when not checked. */
  readonly originalStillMatchesRecord: boolean | null;
}

/** Row 2816: licence findings the user acknowledged (each `acknowledgeKey` of a blocking finding). */
export const acknowledgeLicensesSchema = z.array(z.string().min(1).max(2400)).max(16).optional();

/** Requests for the lineage view and replay (spread into the Train request union). */
export function lineageRequestSchemas<Model extends z.ZodTypeAny, Name extends z.ZodTypeAny, Path extends z.ZodTypeAny>(modelId: Model, name: Name, absolutePath: Path) {
  const nodeId = z.string().min(1).max(160);
  return [
    z.object({ op: z.literal("modelLineage"), model: modelId }).strict(),
    z.object({ op: z.literal("replayLineageStep"), model: modelId, nodeId, name, recipePath: absolutePath.optional(), datasetPath: absolutePath.optional(), acknowledgeLicenses: acknowledgeLicensesSchema }).strict(),
    z.object({ op: z.literal("verifyLineageReplay"), model: modelId, nodeId, replayModel: modelId }).strict(),
  ] as const;
}

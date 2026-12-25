import { createHash } from "node:crypto";
import { lstat, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import {
  MODEL_CARD_FILE,
  MODEL_LINEAGE_FILE,
  MODEL_LINEAGE_MAX_NODES,
  buildDerivedModelCard,
  canonicalJson,
  compareLineageReplay,
  lineageGraph,
  lineageNodeId,
  lineageReplayPlan,
  modelLineageSchema,
  type AdapterRecord,
  type DerivationLicenseCheck,
  type LineageReplayOutcome,
  type LineageScore,
  type ModelLineage,
  type ModelLineageView,
  type TrainingEvaluationReport,
} from "@orvlet/shared/train-and-export";
import { hashRegularFile, hashTrainingModelDirectory } from "./trainingEvidenceFiles.js";

/**
 * Lineage record and generated card for derived models (specs/model-lineage-and-card-rows-2815-2816.md).
 * Async IO only. Writing is best effort: a failure here is logged and never fails the finished export.
 */

const MAX_LINEAGE_BYTES = 2 * 1024 * 1024;

// The shared index exports the Studio lineage graph's `LineageNode` under that name; the record's own
// node, kind and recipe types are taken from `ModelLineage`, the schema this file writes.
type LineageNode = ModelLineage["nodes"][number];
type LineageNodeKind = LineageNode["kind"];
type LineageRecipe = LineageNode["recipe"];

export interface LineageStep {
  readonly kind: LineageNodeKind;
  readonly label: string;
  readonly recipe: LineageRecipe;
  readonly scores?: readonly LineageScore[];
}

/** Hash of a model folder (metadata sidecars excluded) or of a single file; null with a reason when unreadable. */
export async function hashModelPath(path: string): Promise<{ sha256: string | null; reason: string | null }> {
  try {
    const info = await lstat(path);
    if (info.isDirectory()) return { sha256: await hashTrainingModelDirectory(path), reason: null };
    return { sha256: await hashRegularFile(path), reason: null };
  } catch (error) {
    return { sha256: null, reason: error instanceof Error ? error.message.slice(0, 200) : "The path could not be hashed." };
  }
}

export async function readModelLineage(folder: string): Promise<ModelLineage | undefined> {
  try {
    const path = join(folder, MODEL_LINEAGE_FILE);
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_LINEAGE_BYTES) return undefined;
    const parsed = modelLineageSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function makeNode(
  kind: LineageNodeKind,
  label: string,
  recipe: LineageRecipe,
  parents: readonly string[],
  hash: { sha256: string | null; reason: string | null },
  createdAt: string,
  scores: readonly LineageScore[] = [],
): LineageNode {
  return {
    id: lineageNodeId(kind, recipe, parents, hash.sha256),
    kind, label, recipe, parents: [...parents], sha256: hash.sha256, hashReason: hash.sha256 ? null : hash.reason ?? "Not hashed.", createdAt,
    scores: [...scores],
  };
}

function evaluationScores(report: TrainingEvaluationReport): LineageScore[] {
  const point = (subject: string, measurement: TrainingEvaluationReport["measurements"]["baseModel"]): LineageScore =>
    measurement.status === "measured"
      ? { metric: report.metric.name, subject, value: measurement.value, unit: report.metric.unit, reason: null }
      : { metric: report.metric.name, subject, value: null, unit: report.metric.unit, reason: measurement.reason };
  return [
    point("base model", report.measurements.baseModel),
    point("trained adapter", report.measurements.trainedAdapter),
    point("reloaded fused model", report.measurements.reloadedFusedModel),
  ];
}

export interface DerivedRecordInput {
  /** The folder that receives `.orvlet-lineage.json` and the card. */
  readonly outputDirectory: string;
  /** What was produced: a model folder or one exported file. */
  readonly hashTarget: string;
  readonly modelName: string;
  readonly now: () => number;
  readonly parents: readonly OrvletEngineModel[];
  readonly step: LineageStep;
  /** A fine-tune behind a fuse: its data and training nodes join the graph. */
  readonly adapter?: AdapterRecord;
  readonly evaluation?: TrainingEvaluationReport | undefined;
  readonly licenseCheck?: DerivationLicenseCheck | undefined;
  readonly logger?: { warn(message: string): void } | undefined;
}

/** Builds the lineage of a derived model from its parents' lineage (when recorded) and the step just run. */
export async function buildDerivedLineage(input: DerivedRecordInput): Promise<ModelLineage> {
  const createdAt = new Date(input.now()).toISOString();
  const nodes: LineageNode[] = [];
  const add = (node: LineageNode): LineageNode => {
    const existing = nodes.find((item) => item.id === node.id);
    if (existing) return existing;
    nodes.push(node);
    return node;
  };
  const parentModels: ModelLineage["parentModels"] = [];
  const heads: string[] = [];
  for (const parent of input.parents) {
    const inherited = await readModelLineage(parent.path);
    let head: string;
    if (inherited) {
      for (const node of inherited.nodes) add(node);
      head = inherited.head;
    } else {
      const hash = await hashModelPath(parent.path);
      head = add(makeNode("base", parent.id, { model: parent.id, format: parent.format, ...(parent.quantization ? { quantization: String(parent.quantization) } : {}) }, [], hash, createdAt)).id;
    }
    heads.push(head);
    const license = parent.license;
    parentModels.push({
      id: parent.id,
      nodeId: head,
      license: license
        ? { id: license.id ?? null, name: license.name ?? null, link: license.link ?? null, category: license.category, summary: license.summary }
        : null,
    });
  }
  const dataSources: ModelLineage["dataSources"] = [];
  let stepParents = [...heads];
  if (input.adapter) {
    const data = add(makeNode("data", input.adapter.datasetName, { name: input.adapter.datasetName, trainExamples: input.adapter.trainExamples, validExamples: input.adapter.validExamples }, [], { sha256: input.adapter.datasetSHA256, reason: null }, createdAt));
    dataSources.push({ name: input.adapter.datasetName, sha256: input.adapter.datasetSHA256, nodeId: data.id });
    const train = add(makeNode(
      "train",
      `Fine-tune ${input.adapter.name}`,
      {
        op: "startTraining", baseModel: input.adapter.baseModel, adapterId: input.adapter.id, datasetName: input.adapter.datasetName,
        method: input.adapter.hyperparameters.method ?? "sft", iterations: input.adapter.iterations,
        hyperparameters: JSON.stringify(input.adapter.hyperparameters).slice(0, 4096),
      },
      [...heads, data.id],
      { sha256: input.adapter.adapterSHA256, reason: null },
      new Date(input.adapter.createdAt).toISOString(),
      [
        { metric: "final-train-loss", subject: "adapter", value: input.adapter.finalTrainLoss, unit: "nats/token", reason: input.adapter.finalTrainLoss === null ? "Not reported by the trainer." : null },
        { metric: "final-validation-loss", subject: "adapter", value: input.adapter.finalValidLoss, unit: "nats/token", reason: input.adapter.finalValidLoss === null ? "Not reported by the trainer." : null },
      ],
    ));
    stepParents = [train.id, ...heads];
  }
  const output = await hashModelPath(input.hashTarget);
  const step = add(makeNode(input.step.kind, input.step.label, input.step.recipe, stepParents, output, createdAt, input.step.scores ?? []));
  if (input.evaluation) {
    const reportHash = createHash("sha256").update(canonicalJson(input.evaluation)).digest("hex");
    add(makeNode("evaluate", `Held-out evaluation (${input.evaluation.method})`, { metric: input.evaluation.metric.name, split: input.evaluation.evaluation.split, evaluatedRows: input.evaluation.evaluation.evaluatedRows, reportId: input.evaluation.id }, [step.id], { sha256: reportHash, reason: null }, createdAt, evaluationScores(input.evaluation)));
  }
  if (nodes.length > MODEL_LINEAGE_MAX_NODES) throw new Error("The lineage is too long to record.");
  return {
    format: "orvlet.model-lineage", version: 1, model: input.modelName, head: step.id, nodes,
    parentModels, dataSources, licenseCheck: input.licenseCheck ?? null, createdAt,
  };
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const partial = `${path}.partial`;
  await writeFile(partial, text, { mode: 0o644 });
  await rename(partial, path).catch(async (error: unknown) => {
    await rm(partial, { force: true });
    throw error;
  });
}

/** Writes the lineage record and the card next to the derived model. Never throws. */
export async function recordDerivedModel(input: DerivedRecordInput): Promise<ModelLineage | undefined> {
  try {
    const lineage = await buildDerivedLineage(input);
    const checked = modelLineageSchema.parse(lineage);
    await writeAtomic(join(input.outputDirectory, MODEL_LINEAGE_FILE), `${JSON.stringify(checked, null, 2)}\n`);
    await writeAtomic(join(input.outputDirectory, MODEL_CARD_FILE), buildDerivedModelCard(checked));
    return checked;
  } catch (error) {
    input.logger?.warn(`[training] the lineage record of ${input.modelName} could not be saved (${error instanceof Error ? error.name : "unknown"})`);
    return undefined;
  }
}

// ── Views ──

export async function describeModelLineage(model: OrvletEngineModel): Promise<ModelLineageView> {
  const folder = model.format === "gguf" ? join(model.path, "..") : model.path;
  const lineage = await readModelLineage(folder);
  if (!lineage) {
    const legacy = await readFile(join(folder, ".orvlet-model.json"), "utf8").then((text) => (JSON.parse(text) as { derivedFrom?: unknown }).derivedFrom, () => undefined);
    return { model: model.id, status: "none", ...(legacy !== undefined ? { legacyDerivedFrom: legacy } : {}) };
  }
  return {
    model: model.id, status: "recorded", lineage, graph: lineageGraph(lineage), card: buildDerivedModelCard(lineage),
    replay: lineage.nodes.map((node) => lineageReplayPlan(lineage, node.id)),
  };
}

function scoresOf(lineage: ModelLineage): LineageScore[] {
  // Only held-out evaluations compare across runs; training losses of an inherited adapter would match trivially.
  return lineage.nodes.filter((node) => node.kind === "evaluate").flatMap((node) => node.scores);
}

/**
 * Compares a replayed model with the recorded step: fresh hashes of both outputs, then their measured
 * scores when the hashes differ. The original is hashed again so a changed original is reported.
 */
export async function verifyLineageReplay(
  original: OrvletEngineModel,
  nodeId: string,
  replayed: OrvletEngineModel,
): Promise<LineageReplayOutcome> {
  const folder = (model: OrvletEngineModel) => (model.format === "gguf" ? join(model.path, "..") : model.path);
  const lineage = await readModelLineage(folder(original));
  const node = lineage?.nodes.find((item) => item.id === nodeId);
  if (!lineage || !node) {
    return { nodeId, result: "unverifiable", expectedSha256: null, actualSha256: null, comparedScores: 0, message: "This model has no recorded step with that id.", originalStillMatchesRecord: null };
  }
  const replayedLineage = await readModelLineage(folder(replayed));
  const actual = await hashModelPath(replayed.path);
  const originalNow = node.id === lineage.head ? await hashModelPath(original.path) : undefined;
  const verdict = compareLineageReplay({
    nodeId,
    expectedSha256: node.sha256,
    actualSha256: actual.sha256,
    expectedScores: scoresOf(lineage),
    actualScores: replayedLineage ? scoresOf(replayedLineage) : [],
  });
  return { ...verdict, originalStillMatchesRecord: originalNow ? originalNow.sha256 === node.sha256 : null };
}

// ── Recorders called by the export jobs (kept here so the job files stay small) ──

interface RecorderContext {
  readonly now: () => number;
  readonly logger?: { warn(message: string): void } | undefined;
}

export function recordFuseLineage(
  context: RecorderContext,
  input: { outputDirectory: string; base?: OrvletEngineModel | undefined; adapterId: string; adapter?: AdapterRecord | undefined; report?: TrainingEvaluationReport | undefined; licenseCheck?: DerivationLicenseCheck | undefined },
): Promise<ModelLineage | undefined> {
  return recordDerivedModel({
    outputDirectory: input.outputDirectory, hashTarget: input.outputDirectory, modelName: basename(input.outputDirectory), now: context.now,
    parents: input.base ? [input.base] : [],
    step: { kind: "merge", label: `Fuse adapter ${input.adapterId} into ${input.base?.id ?? "the base model"}`, recipe: { op: "fuse", adapterId: input.adapterId, ...(input.base ? { model: input.base.id } : {}) } },
    ...(input.adapter ? { adapter: input.adapter } : {}),
    evaluation: input.report, licenseCheck: input.licenseCheck, logger: context.logger,
  });
}

export function recordQuantizeLineage(
  context: RecorderContext,
  input: { outputDirectory: string; base: OrvletEngineModel; label: string; recipe: LineageRecipe; licenseCheck?: DerivationLicenseCheck | undefined },
): Promise<ModelLineage | undefined> {
  return recordDerivedModel({
    outputDirectory: input.outputDirectory, hashTarget: input.outputDirectory, modelName: basename(input.outputDirectory), now: context.now,
    parents: [input.base], step: { kind: "quantize", label: input.label, recipe: input.recipe },
    licenseCheck: input.licenseCheck, logger: context.logger,
  });
}

export function recordGgufLineage(
  context: RecorderContext,
  input: { outputFile: string; parent: OrvletEngineModel; quantization: string; adapterId?: string | undefined; adapter?: AdapterRecord | undefined; report?: TrainingEvaluationReport | undefined; licenseCheck?: DerivationLicenseCheck | undefined },
): Promise<ModelLineage | undefined> {
  return recordDerivedModel({
    outputDirectory: dirname(input.outputFile), hashTarget: input.outputFile, modelName: basename(input.outputFile), now: context.now,
    parents: [input.parent],
    step: {
      kind: "export", label: `Export ${input.quantization} GGUF from ${input.parent.id}`,
      recipe: { op: "exportGguf", quantization: input.quantization, model: input.parent.id, ...(input.adapterId ? { adapterId: input.adapterId } : {}) },
    },
    ...(input.adapter ? { adapter: input.adapter } : {}),
    evaluation: input.report, licenseCheck: input.licenseCheck, logger: context.logger,
  });
}

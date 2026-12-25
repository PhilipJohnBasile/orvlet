import { readRawTextInput } from "./rawTextTrainingRow2801.js";
import { PreferenceCurationStore } from "./preferenceCuration.js";
/** Main-owned source review, immutable prepared snapshots, and verified training handoff. */
import { readTrainingDataset, writeTrainingSplit } from "./trainingData.js";
import type { TrainingRequest, TrainingResult } from "@orvlet/shared/train-and-export";
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile, lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { assembleDataset, mapDatasetRow, trainingRowText, datasetAssemblyPlanSchema, preparedDatasetIdSchema, preparedDatasetManifestSchema, DATASET_MAX_BYTES, DATASET_MAX_EXAMPLES, type DatasetAssemblyPlan, type DatasetAssemblyReview, type PreparedDatasetManifest, type PreparedDatasetView, type PreparedSplit, validateTrainingDataset } from "@orvlet/shared/train-and-export";
import { datasetDigest, decodeDatasetSource, readBoundedDatasetFile } from "./datasetDecode.js";

const SPLITS = ["train", "valid", "test"] as const;
interface Receipt { plan: DatasetAssemblyPlan; review: DatasetAssemblyReview; allowedExclusions: Set<string>; prepared?: PreparedDatasetView; curation?: { id: string; sourceSHA256: string } }
const stablePlan = (plan: DatasetAssemblyPlan) => JSON.stringify({ ...plan, excludedRows: [] });
export class DatasetPreparationService {
  private working = false;
  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.working) throw new Error("Another dataset preparation operation is running. Wait for it to finish.");
    this.working = true;
    try { return await work(); } finally { this.working = false; }
  }
  private readonly receipts = new Map<string, Receipt>();
  private readonly pending = new Map<string, Promise<PreparedDatasetView>>();
  private readonly curator: PreferenceCurationStore;
  constructor(private readonly root: string) { this.curator = new PreferenceCurationStore(join(root, "curations")); }
  async handle(request: TrainingRequest): Promise<TrainingResult | undefined> {
    if (request.op === "savePreferencePairs") return { ok: true, preferenceSnapshot: await this.exclusive(() => this.curator.save(request.draft)) };
    if (request.op === "listPreferencePairs") return { ok: true, preferenceSnapshots: await this.exclusive(() => this.curator.list()) };
    if (request.op === "loadPreferencePairs") return { ok: true, preferenceSnapshot: await this.exclusive(() => this.curator.load(request.id).then((value) => value.snapshot)) };
    if (request.op === "exportPreferencePairs") return this.exclusive(async () => {
      const saved = await this.curator.load(request.id, request.sourceSHA256);
      return { ok: true, preferenceExport: { name: "preference-pairs.jsonl", jsonl: saved.jsonl, sourceSHA256: saved.snapshot.sourceSHA256 } };
    });
    if (request.op === "reviewPreferencePairs") return this.exclusive(async () => {
      const saved = await this.curator.load(request.id, request.sourceSHA256);
      const plan: DatasetAssemblyPlan = { sources: [{ path: saved.path, split: "train", mapping: { format: "preference", prompt: "prompt", chosen: "chosen", rejected: "rejected" } }], mode: "automatic", seed: 42, validPercent: 10, testPercent: 10, createMissingHoldouts: true, excludedRows: [] };
      const review = await this.reviewOnce(plan);
      if (review.sources[0]?.sha256 !== saved.snapshot.sourceSHA256) {
        this.receipts.delete(review.id);
        throw new Error("Curation source changed during review. Reload the saved snapshot.");
      }
      this.receipts.get(review.id)!.curation = { id: saved.snapshot.id, sourceSHA256: saved.snapshot.sourceSHA256 };
      return { ok: true, assemblyReview: review };
    });
    if (request.op === "inspectDatasetSource") return { ok: true, sourceInspection: await this.inspect(request.path) };
    if (request.op === "reviewDatasetAssembly") return { ok: true, assemblyReview: await this.review(request.plan, request.previousReviewId) };
    if (request.op === "prepareDatasetAssembly") return { ok: true, preparedDataset: await this.prepare(request.reviewId) };
    return undefined;
  }
  inspect(path: string) { return this.exclusive(() => decodeDatasetSource(path).then((source) => source.inspection)); }
  /** Contamination reference files (row 2799): decoded, mapped like sources, bounded, and bound into the review. */
  private async decodeReferences(plan: DatasetAssemblyPlan) {
    const texts: string[] = [];
    const checks: Array<{ path: string; sha256: string; rows: number }> = [];
    for (const reference of plan.contaminationSources ?? []) {
      const result = await decodeDatasetSource(reference.path, DATASET_MAX_BYTES);
      for (const entry of result.rows) {
        if (!entry.value) continue;
        try { texts.push(trainingRowText(mapDatasetRow(entry.value, reference.mapping))); } catch { /* an unmappable reference row cannot match */ }
      }
      checks.push({ path: result.inspection.path, sha256: result.inspection.sha256, rows: result.rows.length });
    }
    return { texts, checks };
  }
  private async decode(plan: DatasetAssemblyPlan) {
    const sources = [];
    let bytes = 0, rows = 0, decodedBytes = 0;
    for (const source of plan.sources) {
      const result = await decodeDatasetSource(source.path, DATASET_MAX_BYTES - bytes);
      bytes += result.inspection.bytes; rows += result.rows.length; decodedBytes += result.decodedBytes;
      if (rows > DATASET_MAX_EXAMPLES || decodedBytes > DATASET_MAX_BYTES) throw new Error("Assembly exceeds 100,000 rows or 256 MiB decoded data.");
      sources.push(result);
    }
    return sources;
  }
  review(input: DatasetAssemblyPlan, previousReviewId?: string): Promise<DatasetAssemblyReview> {
    return this.exclusive(() => this.reviewOnce(input, previousReviewId));
  }
  private async reviewOnce(input: DatasetAssemblyPlan, previousReviewId?: string): Promise<DatasetAssemblyReview> {
    const plan = datasetAssemblyPlanSchema.parse(input);
    const sources = await this.decode(plan);
    const previous = previousReviewId ? this.receipts.get(previousReviewId) : undefined;
    const references = await this.decodeReferences(plan);
    const hashes = [...sources.map((source) => source.inspection.sha256), ...references.checks.map((check) => check.sha256)];
    const compatible = previous && stablePlan(previous.plan) === stablePlan(plan) && JSON.stringify([...previous.review.sources.map((s) => s.sha256), ...(previous.review.checkSources ?? []).map((c) => c.sha256)]) === JSON.stringify(hashes);
    if (plan.excludedRows.length) {
      if (!compatible) throw new Error("Exclusions need a fresh review of these exact files, mappings and splits.");
      if (plan.excludedRows.some((id) => !previous.allowedExclusions.has(id))) throw new Error("Only rows shown as issues in the reviewed input can be excluded.");
    }
    const assembled = assembleDataset(plan, sources.map((source) => source.rows), references.texts);
    const id = randomUUID();
    const review: DatasetAssemblyReview = { id, ok: assembled.problems.length === 0 && assembled.issues.every((issue) => issue.excluded), sources: sources.map((source) => source.inspection),
      ...(references.checks.length ? { checkSources: references.checks } : {}), counts: assembled.counts, issues: assembled.issues, problems: assembled.problems, excluded: assembled.excluded,
      format: plan.sources[0]!.mapping.format,
      preview: SPLITS.flatMap((split) => assembled.rows.filter((row) => row.split === split).slice(0, 3).map((row) => ({ rowId: row.rowId, split, text: JSON.stringify(row.value).slice(0, 400) }))) };
    const allowedExclusions = new Set([...(compatible ? previous.allowedExclusions : []), ...review.issues.map((issue) => issue.rowId)]);
    this.receipts.set(id, { plan, review, allowedExclusions });
    while (this.receipts.size > 16) this.receipts.delete(this.receipts.keys().next().value!);
    return review;
  }
  prepare(reviewId: string): Promise<PreparedDatasetView> {
    const existing = this.pending.get(reviewId);
    if (existing) return existing;
    const work = this.exclusive(() => this.prepareOnce(reviewId));
    this.pending.set(reviewId, work);
    void work.finally(() => this.pending.delete(reviewId)).catch(() => {});
    return work;
  }
  private async prepareOnce(reviewId: string): Promise<PreparedDatasetView> {
    const receipt = this.receipts.get(reviewId);
    if (!receipt?.review.ok) throw new Error("Review an error-free assembly before preparing it.");
    if (receipt.curation) await this.curator.load(receipt.curation.id, receipt.curation.sourceSHA256);
    if (receipt.prepared) { await this.load(receipt.prepared.id); return receipt.prepared; }
    const sources = await this.decode(receipt.plan);
    if (sources.some((source, i) => source.inspection.sha256 !== receipt.review.sources[i]?.sha256)) throw new Error("A dataset source changed since review. Review again before preparing.");
    const references = await this.decodeReferences(receipt.plan);
    if (JSON.stringify(references.checks.map((c) => c.sha256)) !== JSON.stringify((receipt.review.checkSources ?? []).map((c) => c.sha256))) throw new Error("A benchmark or held-out file changed since review. Review again before preparing.");
    const assembly = assembleDataset(receipt.plan, sources.map((source) => source.rows), references.texts);
    if (assembly.problems.length || assembly.issues.some((issue) => !issue.excluded)) throw new Error("The reviewed assembly is no longer valid.");
    const id = randomUUID();
    const contents = Object.fromEntries(SPLITS.map((split) => [split, assembly.rows.filter((row) => row.split === split).map((row) => JSON.stringify(row.value)).join("\n") + "\n"])) as Record<PreparedSplit, string>;
    if (Object.values(contents).reduce((sum, content) => sum + Buffer.byteLength(content), 0) > DATASET_MAX_BYTES) throw new Error("Mapped output exceeds 256 MiB.");
    const body = { version: 1 as const, id, createdAt: Date.now(), plan: receipt.plan,
      sources: sources.map(({ inspection: s }) => ({ path: s.path, sha256: s.sha256, bytes: s.bytes, rows: s.rows })),
      format: receipt.review.format, splits: Object.fromEntries(SPLITS.map((split) => [split, { sha256: datasetDigest(contents[split]), rows: assembly.counts[split] }])) };
    const manifest = preparedDatasetManifestSchema.parse({ ...body, manifestSHA256: datasetDigest(JSON.stringify(body)) });
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const staging = join(this.root, `.preparing-${id}`);
    await mkdir(staging, { mode: 0o700 });
    try {
      for (const split of SPLITS) await writeFile(join(staging, `${split}.jsonl`), contents[split], { flag: "wx", mode: 0o600 });
      await writeFile(join(staging, "manifest.json"), JSON.stringify(manifest), { flag: "wx", mode: 0o600 });
      await rename(staging, join(this.root, id));
    } catch (error) { await rm(staging, { recursive: true, force: true }); throw error; }
    receipt.prepared = { id, manifestSHA256: manifest.manifestSHA256, format: manifest.format, counts: assembly.counts };
    return receipt.prepared;
  }
  async load(id: string): Promise<{ manifest: PreparedDatasetManifest; contents: Record<PreparedSplit, string> }> {
    preparedDatasetIdSchema.parse(id);
    const directory = join(this.root, id);
    if ((await lstat(directory)).isSymbolicLink() || await realpath(directory) !== join(await realpath(this.root), id)) throw new Error("Prepared dataset directory must not be a symbolic link.");
    const read = async (name: string, limit = DATASET_MAX_BYTES) => {
      const path = join(directory, name);
      if ((await lstat(path)).isSymbolicLink()) throw new Error("Prepared dataset files must not be symbolic links.");
      return (await readBoundedDatasetFile(path, limit)).toString("utf8");
    };
    const manifest = preparedDatasetManifestSchema.parse(JSON.parse(await read("manifest.json", 4 * 1024 * 1024)));
    const { manifestSHA256, ...body } = manifest;
    if (manifest.id !== id || datasetDigest(JSON.stringify(body)) !== manifestSHA256) throw new Error("Prepared dataset manifest checksum mismatch.");
    if (SPLITS.reduce((sum, split) => sum + manifest.splits[split].rows, 0) > DATASET_MAX_EXAMPLES || manifest.sources.length !== manifest.plan.sources.length || manifest.sources.some((source, i) => source.path !== manifest.plan.sources[i]?.path) || manifest.plan.sources.some((source) => source.mapping.format !== manifest.format)) throw new Error("Prepared dataset manifest has inconsistent source or split ownership.");
    const contents = {} as Record<PreparedSplit, string>;
    let bytes = 0;
    for (const split of SPLITS) {
      const content = await read(`${split}.jsonl`);
      bytes += Buffer.byteLength(content);
      if (bytes > DATASET_MAX_BYTES) throw new Error("Prepared dataset exceeds 256 MiB.");
      const validation = validateTrainingDataset(content);
      if (datasetDigest(content) !== manifest.splits[split].sha256 || !validation.ok || validation.examples !== manifest.splits[split].rows || validation.format !== manifest.format) throw new Error(`Prepared ${split} dataset changed or is invalid.`);
      contents[split] = content;
    }
    return { manifest, contents };
  }
}

export async function writePreparedTrainingSplit(directory: string, prepared: Awaited<ReturnType<DatasetPreparationService["load"]>>) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const split of SPLITS) await writeFile(join(directory, `${split}.jsonl`), prepared.contents[split], { flag: "wx", mode: 0o600 });
  await writeFile(join(directory, "dataset-manifest.json"), JSON.stringify(prepared.manifest), { flag: "wx", mode: 0o600 });
  return { train: prepared.manifest.splits.train.rows, valid: prepared.manifest.splits.valid.rows };
}

/** Admission is shared by prepared snapshots and the legacy single-file flow; the worker stays unchanged. */
export async function readPreparedOrLegacyTrainingInput(service: DatasetPreparationService, request: Extract<TrainingRequest, { op: "startTraining" }>) {
  if (request.hyperparameters.pretrain) {
    // Row 2801: the source is a folder or file of raw text, copied into the job; there are no JSONL splits.
    if (!request.datasetPath || request.preparedDatasetId) throw new Error("Continued pretraining needs a raw text folder or file, not a prepared dataset.");
    const raw = await readRawTextInput(request.datasetPath, request.hyperparameters.pretrain.replayFile);
    return { sha256: raw.sha256, format: "text" as const, name: raw.name,
      write: async (directory: string) => ({ train: raw.files, valid: 0, ...(await raw.stage(directory)) }) };
  }
  if (Boolean(request.datasetPath) === Boolean(request.preparedDatasetId)) throw new Error("Choose exactly one source file or prepared dataset.");
  const prepared = request.preparedDatasetId ? await service.load(request.preparedDatasetId) : undefined;
  const dataset = prepared ? { validation: { ok: true, format: prepared.manifest.format }, sha256: prepared.manifest.manifestSHA256, content: prepared.contents.train }
    : await readTrainingDataset(request.datasetPath!);
  if (!dataset.validation.ok) throw new Error("The dataset has errors; fix them before training.");
  if ((dataset.validation.format === "preference") !== (request.hyperparameters.method === "dpo")) throw new Error("Preference datasets require DPO; SFT requires chat, completion or text data.");
  if (prepared && (prepared.manifest.splits.train.rows < request.hyperparameters.batchSize || prepared.manifest.splits.valid.rows < request.hyperparameters.batchSize)) throw new Error("Prepared training and validation splits must each contain at least one full batch. Reduce batch size or prepare more data.");
  return { sha256: dataset.sha256, format: dataset.validation.format, name: request.preparedDatasetId ? `Prepared ${request.preparedDatasetId}` : request.datasetPath!.split("/").at(-1) ?? "dataset",
    // Row 1431: the supervisor binds these reviewed hashes into the decision receipt at admission.
    ...(prepared ? { preparedManifestSHA256: prepared.manifest.manifestSHA256, protectedTestSHA256: prepared.manifest.splits.test.sha256 } : {}),
    write: (directory: string) => prepared ? writePreparedTrainingSplit(directory, prepared) : writeTrainingSplit(directory, dataset.content, request.hyperparameters.batchSize, dataset.sha256) };
}

/** Roll back only the newly allocated job's data on staging failure; source/other jobs stay intact. */
export async function writeTrainingInputOrCleanup(input: Awaited<ReturnType<typeof readPreparedOrLegacyTrainingInput>>, directory: string, rollback: () => void) {
  try { return await input.write(directory); }
  catch (error) { rollback(); await rm(directory, { recursive: true, force: true }); throw error; }
}

const PREPARATION_OPERATIONS = ["savePreferencePairs", "listPreferencePairs", "loadPreferencePairs", "exportPreferencePairs", "reviewPreferencePairs", "inspectDatasetSource", "reviewDatasetAssembly", "prepareDatasetAssembly"] as const;
type PreparationRequest = Extract<TrainingRequest, { op: typeof PREPARATION_OPERATIONS[number] }>;
export type NonPreparationTrainingRequest = Exclude<TrainingRequest, PreparationRequest>;
/** Preparation admission stays with its owner; other training operations retain their existing handler. */
export async function routeDatasetPreparation(service: DatasetPreparationService, request: TrainingRequest, otherwise: (request: NonPreparationTrainingRequest) => Promise<TrainingResult>): Promise<TrainingResult> {
  const isPreparation = (value: TrainingRequest): value is PreparationRequest => (PREPARATION_OPERATIONS as readonly string[]).includes(value.op);
  if (!isPreparation(request)) return otherwise(request);
  const result = await service.handle(request);
  if (!result) throw new Error("Preparation request was not handled.");
  return result;
}

/**
 * Main-owned Model Lab lifecycle records (specs/model-lab-lifecycle-rows-1614-1616.md, "Persistence",
 * rows 1614–1615): append-only registry stage records and drift decision records in one serialized,
 * atomic, validated JSON index under the store's private directory. Async IO only. An unreadable or
 * invalid index fails closed and is never silently overwritten. Decision logic stays in the pure
 * shared owners; this store only validates and persists their records.
 */
import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  driftDecisionRecordSchema,
  externalRetrainPlanSchema,
  lineageForArtifact,
  modelEvaluationRecordSchema,
  registryLineageRecordSchema,
  registryStageRecordSchema,
  savedClassicalArtifactRecordSchema,
  LIFECYCLE_MAX_CLASSICAL_ARTIFACTS,
  LIFECYCLE_MAX_DRIFT_DECISIONS,
  LIFECYCLE_MAX_EVALUATION_RECORDS,
  LIFECYCLE_MAX_LINEAGE_RECORDS,
  LIFECYCLE_MAX_RETRAIN_PLANS,
  LIFECYCLE_MAX_STAGE_RECORDS,
  type DriftDecisionRecord,
  type ExternalRetrainPlan,
  type ModelEvaluationRecord,
  type ModelLabLifecycleView,
  type RegistryLineageRecord,
  type RegistryStageRecord,
  type SavedClassicalArtifactRecord,
} from "@orvlet/shared/train-and-export";
import { ensurePrivateDirectory, isErrno } from "./datasetCatalogV153Row1418Storage.js";

const lifecycleIndexSchema = z.strictObject({
  stageRecords: z.array(registryStageRecordSchema).max(LIFECYCLE_MAX_STAGE_RECORDS),
  driftDecisions: z.array(driftDecisionRecordSchema).max(LIFECYCLE_MAX_DRIFT_DECISIONS),
  // Added by the row 1614 monitoring slice; indexes written before it load empty.
  evaluationRecords: z.array(modelEvaluationRecordSchema).max(LIFECYCLE_MAX_EVALUATION_RECORDS).default([]),
  // Added by the row 1616 saved-artifacts slice; indexes written before it load empty.
  classicalArtifacts: z.array(savedClassicalArtifactRecordSchema).max(LIFECYCLE_MAX_CLASSICAL_ARTIFACTS).default([]),
  // Added by the row 1615 lineage slice; indexes written before it load empty.
  lineageRecords: z.array(registryLineageRecordSchema).max(LIFECYCLE_MAX_LINEAGE_RECORDS).default([]),
  // Added by the row 1614 external-retrain handoff slice; indexes written before it load empty.
  retrainPlans: z.array(externalRetrainPlanSchema).max(LIFECYCLE_MAX_RETRAIN_PLANS).default([]),
});

export class ModelLabLifecycleStoreRows1614_1615 {
  #stageRecords: RegistryStageRecord[] = [];
  #driftDecisions: DriftDecisionRecord[] = [];
  #evaluationRecords: ModelEvaluationRecord[] = [];
  #classicalArtifacts: SavedClassicalArtifactRecord[] = [];
  #lineageRecords: RegistryLineageRecord[] = [];
  #retrainPlans: ExternalRetrainPlan[] = [];
  #loaded?: Promise<void>;
  #mutations: Promise<void> = Promise.resolve();
  readonly #indexPath: string;

  constructor(private readonly root: string) {
    this.#indexPath = join(root, "index.json");
  }

  async load(): Promise<void> {
    if (!this.#loaded) this.#loaded = this.#readIndex();
    return this.#loaded;
  }

  /** The stored records, oldest first (append order). */
  async view(): Promise<ModelLabLifecycleView> {
    await this.load();
    return {
      stageRecords: [...this.#stageRecords],
      driftDecisions: [...this.#driftDecisions],
      evaluationRecords: [...this.#evaluationRecords],
      classicalArtifacts: [...this.#classicalArtifacts],
      lineageRecords: [...this.#lineageRecords],
      retrainPlans: [...this.#retrainPlans],
    };
  }

  /** Append stage records produced by the pure promotion/rollback gates; prior records are untouched. */
  async appendStageRecords(
    records: readonly RegistryStageRecord[],
    expected?: { stages: number; evaluations: number },
  ): Promise<void> {
    const validated = records.map((record) => registryStageRecordSchema.parse(record));
    return this.#mutate(async () => {
      if (expected && (this.#stageRecords.length !== expected.stages || this.#evaluationRecords.length !== expected.evaluations)) {
        throw new Error("The registry changed while the promotion was evaluated. Review the current stages and evaluations and try again.");
      }
      if (this.#stageRecords.length + validated.length > LIFECYCLE_MAX_STAGE_RECORDS)
        throw new Error("Registry stage record limit reached; export the records before adding more.");
      const next = [...this.#stageRecords, ...validated];
      await this.#persist(next);
      this.#stageRecords = next;
    });
  }

  /** Store one drift decision record; a duplicate id is refused rather than overwritten. */
  async recordDriftDecision(decision: DriftDecisionRecord): Promise<void> {
    const validated = driftDecisionRecordSchema.parse(decision);
    return this.#mutate(async () => {
      if (this.#driftDecisions.some((stored) => stored.id === validated.id))
        throw new Error("This drift decision is already recorded.");
      if (this.#driftDecisions.length >= LIFECYCLE_MAX_DRIFT_DECISIONS)
        throw new Error("Drift decision record limit reached; export the records before adding more.");
      this.#driftDecisions.push(validated);
      await this.#persist();
    });
  }

  /** Store one versioned-eval monitoring record; a duplicate id is refused rather than overwritten. */
  async recordEvaluation(evaluation: ModelEvaluationRecord): Promise<void> {
    const validated = modelEvaluationRecordSchema.parse(evaluation);
    return this.#mutate(async () => {
      if (this.#evaluationRecords.some((stored) => stored.id === validated.id))
        throw new Error("This model evaluation is already recorded.");
      if (this.#evaluationRecords.length >= LIFECYCLE_MAX_EVALUATION_RECORDS)
        throw new Error("Model evaluation record limit reached; export the records before adding more.");
      this.#evaluationRecords.push(validated);
      await this.#persist();
    });
  }

  /** Save one classical model artifact (row 1616); a duplicate id is refused rather than overwritten. */
  async saveClassicalArtifact(record: SavedClassicalArtifactRecord): Promise<void> {
    const validated = savedClassicalArtifactRecordSchema.parse(record);
    if (JSON.stringify(validated).length > 2 * 1024 * 1024)
      throw new Error("The classical model artifact is too large to save.");
    return this.#mutate(async () => {
      if (this.#classicalArtifacts.some((stored) => stored.id === validated.id))
        throw new Error("This classical model is already saved.");
      if (this.#classicalArtifacts.length >= LIFECYCLE_MAX_CLASSICAL_ARTIFACTS)
        throw new Error("Saved classical model limit reached; remove one before saving more.");
      this.#classicalArtifacts.push(validated);
      await this.#persist();
    });
  }

  /** Remove one saved classical model by id; an unknown id is refused. */
  async removeClassicalArtifact(id: string): Promise<void> {
    return this.#mutate(async () => {
      const index = this.#classicalArtifacts.findIndex((stored) => stored.id === id);
      if (index === -1) throw new Error("No saved classical model with that id.");
      this.#classicalArtifacts.splice(index, 1);
      await this.#persist();
    });
  }

  /** Store one real-run lineage record; an artifact that already has lineage is refused, not overwritten. */
  async recordLineage(lineage: RegistryLineageRecord): Promise<void> {
    const validated = registryLineageRecordSchema.parse(lineage);
    return this.#mutate(async () => {
      if (lineageForArtifact(this.#lineageRecords, validated.artifactId))
        throw new Error("This artifact already has a recorded training-run lineage.");
      if (this.#lineageRecords.length >= LIFECYCLE_MAX_LINEAGE_RECORDS)
        throw new Error("Registry lineage record limit reached; export the records before adding more.");
      this.#lineageRecords.push(validated);
      await this.#persist();
    });
  }

  /** Store one external-retrain handoff plan; a duplicate plan id or candidate artifact id is refused. */
  async recordRetrainPlan(plan: ExternalRetrainPlan): Promise<void> {
    const validated = externalRetrainPlanSchema.parse(plan);
    return this.#mutate(async () => {
      if (this.#retrainPlans.some((stored) => stored.id === validated.id))
        throw new Error("This retraining plan is already recorded.");
      if (this.#retrainPlans.some((stored) => stored.candidateArtifactId === validated.candidateArtifactId))
        throw new Error("A retraining plan already binds this candidate artifact.");
      if (this.#retrainPlans.length >= LIFECYCLE_MAX_RETRAIN_PLANS)
        throw new Error("Retraining plan record limit reached; export the records before adding more.");
      this.#retrainPlans.push(validated);
      await this.#persist();
    });
  }

  async #mutate(work: () => Promise<void>): Promise<void> {
    const operation = this.#mutations.then(async () => {
      await this.load();
      await work();
    });
    this.#mutations = operation.catch(() => undefined);
    await operation;
  }

  async #readIndex(): Promise<void> {
    await ensurePrivateDirectory(this.root);
    let content: string;
    try {
      const info = await lstat(this.#indexPath);
      if (info.isSymbolicLink() || !info.isFile() || info.size > 16 * 1024 * 1024)
        throw new Error("Model Lab lifecycle state is not a regular bounded file.");
      content = await readFile(this.#indexPath, "utf8");
    } catch (error) {
      if (isErrno(error, "ENOENT")) return;
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(content) as unknown;
    } catch {
      throw new Error("Model Lab lifecycle state is invalid.");
    }
    const parsed = lifecycleIndexSchema.safeParse(raw);
    if (!parsed.success) throw new Error("Model Lab lifecycle state is invalid.");
    const ids = new Set<string>();
    for (const decision of parsed.data.driftDecisions) {
      if (ids.has(decision.id)) throw new Error("Model Lab lifecycle state is invalid.");
      ids.add(decision.id);
    }
    const evaluationIds = new Set<string>();
    for (const evaluation of parsed.data.evaluationRecords) {
      if (evaluationIds.has(evaluation.id)) throw new Error("Model Lab lifecycle state is invalid.");
      evaluationIds.add(evaluation.id);
    }
    const lineageArtifacts = new Set<string>();
    for (const lineage of parsed.data.lineageRecords) {
      if (lineageArtifacts.has(lineage.artifactId)) throw new Error("Model Lab lifecycle state is invalid.");
      lineageArtifacts.add(lineage.artifactId);
    }
    const artifactIds = new Set<string>();
    for (const artifact of parsed.data.classicalArtifacts) {
      if (artifactIds.has(artifact.id)) throw new Error("Model Lab lifecycle state is invalid.");
      artifactIds.add(artifact.id);
    }
    const planIds = new Set<string>();
    const planCandidates = new Set<string>();
    for (const plan of parsed.data.retrainPlans) {
      if (planIds.has(plan.id) || planCandidates.has(plan.candidateArtifactId))
        throw new Error("Model Lab lifecycle state is invalid.");
      planIds.add(plan.id);
      planCandidates.add(plan.candidateArtifactId);
    }
    this.#stageRecords = [...parsed.data.stageRecords];
    this.#driftDecisions = [...parsed.data.driftDecisions];
    this.#evaluationRecords = [...parsed.data.evaluationRecords];
    this.#lineageRecords = [...parsed.data.lineageRecords];
    this.#retrainPlans = [...parsed.data.retrainPlans];
    this.#classicalArtifacts = [...parsed.data.classicalArtifacts];
  }

  async #persist(stageRecords = this.#stageRecords): Promise<void> {
    await ensurePrivateDirectory(this.root);
    const temp = `${this.#indexPath}.${randomUUID()}.tmp`;
    const index = lifecycleIndexSchema.parse({
      stageRecords,
      driftDecisions: this.#driftDecisions,
      evaluationRecords: this.#evaluationRecords,
      lineageRecords: this.#lineageRecords,
      retrainPlans: this.#retrainPlans,
      classicalArtifacts: this.#classicalArtifacts,
    });
    await writeFile(temp, JSON.stringify(index), { flag: "wx", mode: 0o600 });
    await rename(temp, this.#indexPath);
  }
}

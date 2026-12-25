/**
 * Lineage and replay (row 2815, specs/model-studio-lineage-row2815.md). A training job saves its recipe when
 * it starts; the graph is derived from existing records; a replay starts the recorded recipe as a new job and,
 * when it finishes, records whether its adapter is byte-identical or measured-equal to the original.
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  buildLineageGraph,
  canonicalRecipeJson,
  judgeReplay,
  lineageRecipeSchema,
  replayVerdictSchema,
  type LineageGraph,
  type LineageRecipe,
  type ReplayVerdict,
  type TrainingAdapterView,
  type TrainingJob,
  type ModelEvaluationRecord,
} from "@orvlet/shared/train-and-export";
import { z } from "zod";
import { StudioJsonStore } from "./studioJsonStore.js";

const pendingSchema = z.object({ replayJobId: z.string(), originalJobId: z.string() });
const replayRecordSchema = z.union([replayVerdictSchema.extend({ id: z.string() }), pendingSchema.extend({ id: z.string(), verdict: z.literal("pending") })]);
type ReplayRecord = z.infer<typeof replayRecordSchema>;
const TERMINAL = new Set(["completed", "failed", "stopped", "interrupted"]);

export interface LineageDeps {
  readonly root: string;
  readonly jobDirectory: (id: string) => string;
  readonly now: () => number;
  jobs(): readonly TrainingJob[];
  job(id: string): TrainingJob | undefined;
  adapters(): Promise<readonly TrainingAdapterView[]>;
  evaluations(): Promise<readonly ModelEvaluationRecord[]>;
  startJob(request: { model: string; datasetPath?: string; preparedDatasetId?: string; name: string; hyperparameters: LineageRecipe["hyperparameters"] }): Promise<string>;
  logger: { warn(message: string): void };
  tickMs?: number;
}

export class LineageService {
  private readonly replays: StudioJsonStore<ReplayRecord>;
  private timer: ReturnType<typeof setInterval> | undefined;
  private busy = false;
  private disposed = false;

  constructor(private readonly deps: LineageDeps) {
    this.replays = new StudioJsonStore(join(deps.root, "replays.json"), replayRecordSchema);
    void this.reconcilePending();
  }

  private armTimer(): void {
    if (this.disposed || this.timer !== undefined) return;
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? 1000);
    this.timer.unref?.();
  }

  private disarmTimer(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async reconcilePending(): Promise<void> {
    if (this.disposed) return;
    try {
      const pending = (await this.replays.load()).some((item) => item.verdict === "pending");
      if (this.disposed) return;
      if (pending) await this.tick();
      else this.disarmTimer();
    } catch (error) {
      this.deps.logger.warn(`Lineage: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  isPolling(): boolean {
    return this.timer !== undefined;
  }

  onSystemResume(): void {
    if (this.disposed) return;
    if (this.timer !== undefined) void this.tick();
    else void this.reconcilePending();
  }

  dispose(): void {
    this.disposed = true;
    this.disarmTimer();
  }

  private recipePath(jobId: string) { return join(this.deps.jobDirectory(jobId), "recipe.json"); }

  /** Called when a fine-tune starts: saves the recipe and a copy of the single-file dataset it read. */
  async saveRecipe(job: TrainingJob, request: { model: string; datasetPath?: string; preparedDatasetId?: string; name: string; hyperparameters: LineageRecipe["hyperparameters"] }, datasetSHA256: string): Promise<void> {
    const directory = this.deps.jobDirectory(job.id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    let datasetSnapshot: string | undefined;
    if (request.datasetPath) {
      datasetSnapshot = join(directory, "recipe-dataset.jsonl");
      await copyFile(request.datasetPath, datasetSnapshot);
    }
    const recipe: LineageRecipe = { format: "orvlet.studio-recipe", version: 1, jobId: job.id, model: request.model, datasetSHA256, ...(datasetSnapshot ? { datasetSnapshot } : {}), ...(request.preparedDatasetId ? { preparedDatasetId: request.preparedDatasetId } : {}), name: request.name, hyperparameters: request.hyperparameters };
    await writeFile(this.recipePath(job.id), JSON.stringify(recipe, null, 1), { mode: 0o600 });
  }

  private async readRecipe(jobId: string): Promise<LineageRecipe | undefined> {
    try { return lineageRecipeSchema.parse(JSON.parse(await readFile(this.recipePath(jobId), "utf8"))); } catch { return undefined; }
  }

  async graph(focusAdapterId?: string): Promise<{ graph: LineageGraph; replays: ReplayVerdict[] }> {
    const adapters = await this.deps.adapters();
    const recipes = new Set<string>();
    const recipeHashes: Record<string, string> = {};
    for (const job of this.deps.jobs()) {
      const recipe = await this.readRecipe(job.id);
      if (recipe) { recipes.add(job.id); recipeHashes[job.id] = createHash("sha256").update(canonicalRecipeJson(recipe)).digest("hex"); }
    }
    const evaluations = (await this.deps.evaluations()).map((record) => ({
      id: record.id, adapterId: record.artifactId, label: `${record.metricName} on ${record.evaluationSetVersion}`, ...(record.metric.status === "measured" ? { score: record.metric.value } : {}),
    }));
    const graph = buildLineageGraph({
      jobs: this.deps.jobs(),
      adapters: adapters.map(({ record }) => ({ id: record.id, name: record.name, baseModel: record.baseModel, datasetName: record.datasetName, datasetSHA256: record.datasetSHA256, adapterSHA256: record.adapterSHA256, finalValidLoss: record.finalValidLoss })),
      evaluations, recipes, recipeHashes, ...(focusAdapterId ? { focusAdapterId } : {}),
    });
    const all = await this.replays.load();
    return { graph, replays: all.filter((item): item is Extract<ReplayRecord, { note: string }> => item.verdict !== "pending") };
  }

  /** Starts the recorded recipe of `jobId` again as a new job and remembers it for judging. */
  async replay(jobId: string): Promise<string> {
    const original = this.deps.job(jobId);
    const recipe = await this.readRecipe(jobId);
    if (!original || !recipe) throw new Error("This step has no saved recipe to replay (jobs started before this build, or whose files were removed, cannot be replayed).");
    if (recipe.datasetSnapshot) await readFile(recipe.datasetSnapshot).catch(() => { throw new Error("The saved copy of this job's training data is missing, so it cannot be replayed."); });
    const replayJobId = await this.deps.startJob({
      model: recipe.model,
      ...(recipe.datasetSnapshot ? { datasetPath: recipe.datasetSnapshot } : { preparedDatasetId: recipe.preparedDatasetId! }),
      name: `${recipe.name}-replay`.slice(0, 60).replace(/[^a-z0-9-]/gu, "-"),
      hyperparameters: recipe.hyperparameters,
    });
    await this.replays.update((all) => [{ id: replayJobId, replayJobId, originalJobId: jobId, verdict: "pending" as const }, ...all].slice(0, 100));
    this.armTimer();
    void this.tick();
    return replayJobId;
  }

  private async tick(): Promise<void> {
    if (this.disposed || this.busy) return;
    this.busy = true;
    try {
      const pending = (await this.replays.load()).filter((item) => item.verdict === "pending");
      for (const item of pending) {
        if (this.disposed) return;
        const job = this.deps.job(item.replayJobId);
        if (!job || !TERMINAL.has(job.state)) continue;
        const adapters = await this.deps.adapters();
        const find = (id: string) => adapters.find((view) => view.record.id === id)?.record;
        const original = find(item.originalJobId), replayed = find(item.replayJobId);
        const base = { id: item.id, originalJobId: item.originalJobId, replayJobId: item.replayJobId, at: this.deps.now() };
        const verdict: ReplayRecord =
          job.state === "completed" && original && replayed
            ? { ...base, ...judgeReplay(original, replayed), originalAdapterSHA256: original.adapterSHA256, replayAdapterSHA256: replayed.adapterSHA256, originalValidLoss: original.finalValidLoss, replayValidLoss: replayed.finalValidLoss }
            : { ...base, verdict: "failed", note: (job.detail ?? `The replay ${job.state}.`).slice(0, 500) };
        await this.replays.update((all) => all.map((record) => (record.id === item.id ? verdict : record)));
      }
      const remaining = !this.disposed && (await this.replays.load()).some((item) => item.verdict === "pending");
      if (remaining) this.armTimer();
      else this.disarmTimer();
    } catch (error) {
      this.deps.logger.warn(`Lineage: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.busy = false;
    }
  }
}

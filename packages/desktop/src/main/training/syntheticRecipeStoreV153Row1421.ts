import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  mapSyntheticTrainingRecord,
  renderSyntheticTrainingPrompt,
  syntheticTrainingExportManifestSchema,
  syntheticTrainingRecipeExportSchema,
  syntheticTrainingRecipeListSchema,
  syntheticTrainingRecipeSaveSchema,
  syntheticTrainingRecipeSchema,
  syntheticTrainingRunSchema,
  syntheticTrainingRunSummarySchema,
  syntheticTrainingSampleSchema,
  SYNTHETIC_RECIPE_MAX_RESPONSE_CHARACTERS,
  SYNTHETIC_VERIFICATION_MAX_ATTEMPTS,
  syntheticSampleAdmitted,
  validateTrainingDataset,
  type SyntheticTrainingExportManifest,
  type SyntheticTrainingRecipe,
  type SyntheticTrainingRecipeExport,
  type SyntheticTrainingRecipeList,
  type SyntheticTrainingRun,
  syntheticVerifierEstablishes,
} from "@orvlet/shared/train-and-export";
import { SyntheticRecipeFilesV153Row1421 } from "./syntheticRecipeFilesV153Row1421.js";
import type { SyntheticVerifierExecutor } from "./syntheticVerifierV153Row1548.js";

const RUN_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/u;
const RECIPE_FILE = RUN_FILE;

export interface SyntheticTrainingTextGenerator {
  generate(request: {
    readonly modelId: string;
    readonly systemPrompt: string;
    readonly prompt: string;
    readonly maxOutputTokens: number;
    readonly temperature: number;
    readonly signal: AbortSignal;
  }): Promise<{ readonly modelId: string; readonly text: string; readonly constrainedDecode?: boolean }>;
}

export interface SyntheticRecipeSaveResult { readonly recipe: SyntheticTrainingRecipe; readonly recipeSHA256: string }
export interface SyntheticRecipeGenerationResult { readonly run: SyntheticTrainingRun; readonly message?: string }

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const isUuid = (value: string) => RUN_FILE.test(`${value}.json`);
const hasControlCharacters = (value: string) => Array.from(value).some((character) => {
  const codePoint = character.codePointAt(0) ?? 0;
  return (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d) || codePoint === 0x7f;
});
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Synthetic provenance cannot encode an undefined value.");
  return encoded;
}
const recordDigest = (value: unknown) => sha256(canonicalJson(value));
/** A repair claim exists only for a repair recipe; admission has already required the broken-input failure proof. */
function repairScope(recipe: SyntheticTrainingRecipe): { repairClaim: boolean; repairBrokenSHA256?: string } {
  return recipe.repair ? { repairClaim: true, repairBrokenSHA256: sha256(recipe.repair.brokenInput) } : { repairClaim: false };
}

function manifestSample(sample: SyntheticTrainingRun["samples"][number]) {
  const verification = sample.verifications?.at(-1);
  return {
    id: sample.id, sampleIndex: sample.sampleIndex, promptSHA256: sample.promptSHA256,
    responseSHA256: sample.responseSHA256, generatedAt: sample.generatedAt,
    ...(verification ? { verification } : {}),
  };
}

/** Main-owned local files for saved recipes, sampled runs and hash-bound accepted exports. */
export class SyntheticRecipeStoreV153Row1421 {
  private queue = Promise.resolve();
  private readonly activeRuns = new Set<string>();
  private readonly files: SyntheticRecipeFilesV153Row1421;

  constructor(
    root: string,
    private readonly generator: SyntheticTrainingTextGenerator,
    private readonly now: () => number = Date.now,
    private readonly verifier?: SyntheticVerifierExecutor,
  ) {
    this.files = new SyntheticRecipeFilesV153Row1421(resolve(root));
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work, work);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private recipePath(id: string) { return join(this.files.recipes, `${id}.json`); }
  private runPath(id: string) { return join(this.files.runs, `${id}.json`); }
  private exportPath(id: string) { return join(this.files.exports, `${id}.jsonl`); }
  private manifestPath(id: string) { return join(this.files.exports, `${id}.manifest.json`); }

  private async readRecipe(id: string): Promise<{ recipe: SyntheticTrainingRecipe; recipeSHA256: string }> {
    if (!isUuid(id)) throw new Error("Choose a valid saved recipe.");
    const parsed = syntheticTrainingRecipeSchema.parse(JSON.parse(await this.files.read(this.recipePath(id))) as unknown);
    if (parsed.id !== id) throw new Error("The saved recipe file does not match its ID.");
    return { recipe: parsed, recipeSHA256: recordDigest(parsed) };
  }

  private async readRun(id: string): Promise<SyntheticTrainingRun> {
    if (!isUuid(id)) throw new Error("Choose a valid saved generation run.");
    const run = syntheticTrainingRunSchema.parse(JSON.parse(await this.files.read(this.runPath(id))) as unknown);
    if (run.id !== id || run.recipe.id !== run.recipeId) throw new Error("The saved generation run has inconsistent provenance.");
    if (recordDigest(run.recipe) !== run.recipeSHA256) throw new Error("The saved recipe snapshot changed after generation.");
    for (const sample of run.samples) {
      if (sha256(sample.prompt) !== sample.promptSHA256 || sha256(sample.response) !== sample.responseSHA256) {
        throw new Error("A saved sample changed after generation.");
      }
    }
    return run;
  }

  private async writeRun(run: SyntheticTrainingRun, replace = true): Promise<void> {
    const checked = syntheticTrainingRunSchema.parse(run);
    await this.files.write(this.runPath(checked.id), JSON.stringify(checked), replace);
  }

  async list(): Promise<SyntheticTrainingRecipeList> {
    return this.exclusive(async () => {
      await this.files.prepare();
      const recipeFiles = await this.files.list(this.files.recipes, RECIPE_FILE);
      if (recipeFiles.length > 200) throw new Error("Synthetic training supports up to 200 saved recipes.");
      const recipes: SyntheticTrainingRecipe[] = [];
      const recipeDigests: Record<string, string> = {};
      for (const name of recipeFiles) {
        const saved = await this.readRecipe(name.slice(0, -5));
        recipes.push(saved.recipe);
        recipeDigests[saved.recipe.id] = saved.recipeSHA256;
      }
      const runFiles = await this.files.list(this.files.runs, RUN_FILE);
      if (runFiles.length > 10_000) throw new Error("Synthetic training run history exceeds the listing limit; existing runs are preserved.");
      const runs: ReturnType<typeof syntheticTrainingRunSummarySchema.parse>[] = [];
      for (const name of runFiles) {
        let run = await this.readRun(name.slice(0, -5));
        if (run.status === "running" && !this.activeRuns.has(run.id)) {
          run = { ...run, status: "interrupted", finishedAt: this.now() };
          await this.writeRun(run);
        }
        runs.push(syntheticTrainingRunSummarySchema.parse({
          id: run.id,
          recipeId: run.recipeId,
          modelId: run.modelId,
          seed: run.seed,
          sampleCount: run.sampleCount,
          generatedCount: run.samples.length,
          acceptedCount: run.samples.filter((sample) => sample.review === "accepted").length,
          createdAt: run.createdAt,
          status: run.status,
        }));
      }
      return syntheticTrainingRecipeListSchema.parse({ recipes, recipeDigests, runs: runs.sort((a, b) => b.createdAt - a.createdAt) });
    });
  }

  async save(input: unknown): Promise<SyntheticRecipeSaveResult> {
    return this.exclusive(async () => {
      await this.files.prepare();
      const request = syntheticTrainingRecipeSaveSchema.parse(input);
      if (request.id) {
        const current = await this.readRecipe(request.id);
        if (current.recipeSHA256 !== request.expectedSHA256) throw new Error("This recipe changed since it was opened. Reload it before saving.");
        const recipe = syntheticTrainingRecipeSchema.parse({ ...request.recipe, id: request.id, createdAt: current.recipe.createdAt, updatedAt: this.now() });
        await this.files.write(this.recipePath(recipe.id), JSON.stringify(recipe), true);
        return { recipe, recipeSHA256: recordDigest(recipe) };
      }
      if ((await this.files.list(this.files.recipes, RECIPE_FILE)).length >= 200) throw new Error("Synthetic training supports up to 200 saved recipes.");
      const createdAt = this.now();
      const recipe = syntheticTrainingRecipeSchema.parse({ ...request.recipe, id: randomUUID(), createdAt, updatedAt: createdAt });
      await this.files.write(this.recipePath(recipe.id), JSON.stringify(recipe), false);
      return { recipe, recipeSHA256: recordDigest(recipe) };
    });
  }

  async generate(input: {
    readonly requestId: string;
    readonly recipeId: string;
    readonly recipeSHA256: string;
    readonly modelId: string;
    readonly seed: string;
    readonly sampleCount: number;
    readonly signal: AbortSignal;
  }): Promise<SyntheticRecipeGenerationResult> {
    const initial = await this.exclusive(async () => {
      await this.files.prepare();
      if (this.activeRuns.size > 0) throw new Error("Another synthetic training generation is still running. Wait for it to finish first.");
      if (input.signal.aborted) throw input.signal.reason ?? new Error("Generation was cancelled.");
      const current = await this.readRecipe(input.recipeId);
      if (current.recipeSHA256 !== input.recipeSHA256) throw new Error("This recipe changed since it was opened. Review it again before generating.");
      if (!isUuid(input.requestId)) throw new Error("Generation needs a fresh request ID.");
      for (const name of await this.files.list(this.files.runs, RUN_FILE)) {
        if ((await this.readRun(name.slice(0, -5))).requestId === input.requestId) throw new Error("This generation request was already used. Start a new run to retry.");
      }
      const seed = input.seed.trim();
      if (!seed || seed.length > 2_048 || hasControlCharacters(seed)) {
        throw new Error("Seed text must be 1–2,048 characters without control characters.");
      }
      if (!Number.isSafeInteger(input.sampleCount) || input.sampleCount < 1 || input.sampleCount > 10) throw new Error("Generate between 1 and 10 samples at a time.");
      const modelId = input.modelId.trim();
      if (!modelId || modelId.length > 2_048 || hasControlCharacters(modelId)) throw new Error("Choose one exact local model.");
      const run = syntheticTrainingRunSchema.parse({
        id: randomUUID(), requestId: input.requestId, recipeId: current.recipe.id, recipeSHA256: current.recipeSHA256,
        recipe: current.recipe, modelId, seed, sampleCount: input.sampleCount, maxOutputTokens: current.recipe.maxOutputTokens,
        createdAt: this.now(), status: "running", samples: [],
      });
      await this.writeRun(run, false);
      this.activeRuns.add(run.id);
      return run;
    });
    try {
      return await this.generateSamples(initial, input.signal);
    } finally {
      this.activeRuns.delete(initial.id);
    }
  }

  private async generateSamples(initial: SyntheticTrainingRun, signal: AbortSignal): Promise<SyntheticRecipeGenerationResult> {
    let run = initial;
    let message: string | undefined;
    for (let index = 1; index <= initial.sampleCount; index += 1) {
      if (signal.aborted) break;
      try {
        const prompt = renderSyntheticTrainingPrompt(initial.recipe, initial.seed, index);
        const generated = await this.generator.generate({ modelId: initial.modelId, systemPrompt: initial.recipe.systemPrompt, prompt,
          maxOutputTokens: initial.maxOutputTokens, temperature: initial.recipe.temperature, signal });
        if (signal.aborted) break;
        if (generated.modelId !== initial.modelId) throw new Error("The Engine answered with a different model.");
        if (!generated.text.trim() || generated.text.length > SYNTHETIC_RECIPE_MAX_RESPONSE_CHARACTERS) throw new Error("The Engine answer was empty or exceeded the saved response limit.");
        const sample = syntheticTrainingSampleSchema.parse({
          id: randomUUID(), sampleIndex: index, prompt, response: generated.text,
          promptSHA256: sha256(prompt), responseSHA256: sha256(generated.text), generatedAt: this.now(), review: "pending",
          constrainedDecode: generated.constrainedDecode === true,
        });
        run = { ...run, samples: [...run.samples, sample] };
        await this.exclusive(async () => this.writeRun(run));
      } catch {
        if (signal.aborted) break;
        message = `Generation stopped after ${run.samples.length} of ${run.sampleCount} samples. Earlier samples remain available for review.`;
        break;
      }
    }
    run = { ...run, status: signal.aborted ? "cancelled" : run.samples.length === run.sampleCount ? "complete" : "partial", finishedAt: this.now() };
    await this.exclusive(async () => this.writeRun(run));
    if (signal.aborted) message = `Generation was cancelled after ${run.samples.length} of ${run.sampleCount} samples. Earlier samples remain available for review.`;
    return { run, ...(message ? { message } : {}) };
  }

  async loadRun(id: string): Promise<SyntheticTrainingRun> {
    return this.exclusive(async () => {
      await this.files.prepare();
      const run = await this.readRun(id);
      if (run.status !== "running" || this.activeRuns.has(run.id)) return run;
      const interrupted = { ...run, status: "interrupted" as const, finishedAt: this.now() };
      await this.writeRun(interrupted);
      return interrupted;
    });
  }

  async review(input: { readonly runId: string; readonly sampleId: string; readonly review: "accepted" | "rejected" }): Promise<SyntheticTrainingRun> {
    return this.exclusive(async () => {
      await this.files.prepare();
      let run = await this.readRun(input.runId);
      if (run.status === "running" && this.activeRuns.has(run.id)) throw new Error("Wait for this generation run to finish before reviewing samples.");
      if (run.status === "running") {
        run = { ...run, status: "interrupted", finishedAt: this.now() };
        await this.writeRun(run);
      }
      const index = run.samples.findIndex((sample) => sample.id === input.sampleId);
      if (index < 0) throw new Error("That sample is not part of this saved run.");
      const samples = run.samples.map((sample, sampleIndex) => sampleIndex === index ? { ...sample, review: input.review } : sample);
      const updated = syntheticTrainingRunSchema.parse({ ...run, samples });
      await this.writeRun(updated);
      return updated;
    });
  }

  /**
   * Runs the recipe's declared verifier over every sample of a finished run (row 1548). Each record is
   * appended and persisted as soon as it is judged; earlier failed and unjudged records are kept.
   */
  async verify(input: { readonly runId: string; readonly signal: AbortSignal }): Promise<SyntheticTrainingRun> {
    const initial = await this.exclusive(async () => {
      await this.files.prepare();
      let run = await this.readRun(input.runId);
      if (this.activeRuns.size > 0) throw new Error("Wait for the active synthetic generation or verification to finish first.");
      if (run.status === "running") {
        run = { ...run, status: "interrupted", finishedAt: this.now() };
        await this.writeRun(run);
      }
      if (!run.recipe.verifier) throw new Error("This run's recipe declares no verifier. Choose one in the recipe and generate a new run.");
      if (!this.verifier) throw new Error("Sample verification is unavailable in this build.");
      if (run.samples.length === 0) throw new Error("This run has no samples to verify.");
      if (run.samples.some((sample) => (sample.verifications?.length ?? 0) >= SYNTHETIC_VERIFICATION_MAX_ATTEMPTS)) {
        throw new Error(`A sample in this run already has ${SYNTHETIC_VERIFICATION_MAX_ATTEMPTS} verification records. Earlier records are kept; generate a new run to verify again.`);
      }
      this.activeRuns.add(run.id);
      return run;
    });
    const spec = initial.recipe.verifier!;
    try {
      await this.verifier!.verify({
        verifierId: spec.id,
        requireConstrainedDecode: spec.requireConstrainedDecode,
        samples: initial.samples,
        signal: input.signal,
        ...(initial.recipe.repair ? { repair: { brokenInput: initial.recipe.repair.brokenInput, brokenSHA256: sha256(initial.recipe.repair.brokenInput) } } : {}),
        onSample: (sampleId, record) => this.exclusive(async () => {
          const run = await this.readRun(initial.id);
          const samples = run.samples.map((sample) => sample.id === sampleId && sample.responseSHA256 === record.responseSHA256
            ? { ...sample, verifications: [...(sample.verifications ?? []), record] }
            : sample);
          await this.writeRun(syntheticTrainingRunSchema.parse({ ...run, samples }));
        }),
      });
    } finally {
      this.activeRuns.delete(initial.id);
    }
    return this.exclusive(async () => this.readRun(initial.id));
  }

  /** Accepted samples admitted to training data: all accepted ones, or only verified passes when a verifier is declared. */
  private admitted(run: SyntheticTrainingRun) {
    const accepted = run.samples.filter((sample) => sample.review === "accepted");
    if (!run.recipe.verifier) return { admitted: accepted, excluded: undefined };
    const brokenSHA256 = run.recipe.repair ? sha256(run.recipe.repair.brokenInput) : undefined;
    const admitted = accepted.filter((sample) => syntheticSampleAdmitted(sample, brokenSHA256));
    const rest = accepted.filter((sample) => !syntheticSampleAdmitted(sample, brokenSHA256));
    const failed = rest.filter((sample) => sample.verifications?.at(-1)?.outcome === "failed" && sample.verifications.at(-1)?.responseSHA256 === sample.responseSHA256).length;
    return { admitted, excluded: { failed, unjudged: rest.length - failed } };
  }

  async exportAccepted(runId: string): Promise<SyntheticTrainingRecipeExport> {
    return this.exclusive(async () => {
      await this.files.prepare();
      let run = await this.readRun(runId);
      if (run.status === "running" && this.activeRuns.has(run.id)) throw new Error("Wait for this generation run to finish before exporting samples.");
      if (run.status === "running") {
        run = { ...run, status: "interrupted", finishedAt: this.now() };
        await this.writeRun(run);
      }
      if (this.activeRuns.has(run.id)) throw new Error("Wait for this run's verification to finish before exporting samples.");
      if (!run.samples.some((sample) => sample.review === "accepted")) throw new Error("Accept at least one reviewed sample before handing it to training.");
      const { admitted: accepted, excluded } = this.admitted(run);
      if (accepted.length === 0) {
        throw new Error("No accepted sample passed this recipe's verifier. Failed and unjudged samples stay in the run but are never exported as training data.");
      }
      const records = accepted.map((sample) => mapSyntheticTrainingRecord(run.recipe.outputMapping, sample.prompt, sample.response));
      const jsonl = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
      const validation = validateTrainingDataset(jsonl);
      if (!validation.ok || validation.format !== run.recipe.outputMapping.format) throw new Error("The accepted samples do not form a valid SFT dataset.");
      const jsonlSHA256 = sha256(jsonl);
      const exportId = randomUUID();
      const jsonlPath = this.exportPath(exportId);
      const manifestPath = this.manifestPath(exportId);
      const body = {
        format: "orvlet.synthetic-training-export" as const, version: 1 as const, id: exportId, runId: run.id,
        recipeId: run.recipeId, recipeSHA256: run.recipeSHA256, recipe: run.recipe, modelId: run.modelId, seed: run.seed,
        createdAt: this.now(), outputMapping: run.recipe.outputMapping, jsonlSHA256,
        samples: accepted.map((sample) => manifestSample(sample)),
        ...(excluded ? { excluded } : {}),
        ...(run.recipe.verifier ? { verificationScope: { verifierId: run.recipe.verifier.id, establishes: syntheticVerifierEstablishes(run.recipe.verifier.id), ...repairScope(run.recipe) } } : {}),
      };
      const manifestSHA256 = recordDigest(body);
      const manifest = syntheticTrainingExportManifestSchema.parse({ ...body, manifestSHA256 });
      await this.files.write(jsonlPath, jsonl, false);
      try {
        await this.files.write(manifestPath, JSON.stringify(manifest), false);
        await this.verifyExportInternal(exportId, jsonlPath, jsonlSHA256, manifestSHA256);
      } catch (error) {
        await Promise.all([rm(jsonlPath, { force: true }), rm(manifestPath, { force: true })]);
        throw error;
      }
      return syntheticTrainingRecipeExportSchema.parse({
        id: exportId, runId: run.id, recipeId: run.recipeId, name: `${exportId}.jsonl`, jsonlPath, jsonlSHA256,
        manifestPath, manifestSHA256, acceptedCount: accepted.length, format: run.recipe.outputMapping.format,
      });
    });
  }

  async verifyExport(input: { readonly id: string; readonly jsonlPath: string; readonly jsonlSHA256: string; readonly manifestSHA256: string }): Promise<SyntheticTrainingExportManifest> {
    return this.exclusive(async () => {
      await this.files.prepare();
      return this.verifyExportInternal(input.id, input.jsonlPath, input.jsonlSHA256, input.manifestSHA256);
    });
  }

  private async verifyExportInternal(id: string, path: string, jsonlSHA256: string, manifestSHA256: string): Promise<SyntheticTrainingExportManifest> {
    if (!isUuid(id) || resolve(path) !== resolve(this.exportPath(id))) throw new Error("Choose the exact saved synthetic export for this training run.");
    const manifest = syntheticTrainingExportManifestSchema.parse(JSON.parse(await this.files.read(this.manifestPath(id))) as unknown);
    const { manifestSHA256: savedDigest, ...body } = manifest;
    if (manifest.id !== id || savedDigest !== manifestSHA256 || recordDigest(body) !== savedDigest || manifest.jsonlSHA256 !== jsonlSHA256) {
      throw new Error("Synthetic export provenance changed after review. Export the accepted samples again.");
    }
    const contents = await this.files.read(this.exportPath(id));
    if (sha256(contents) !== jsonlSHA256) throw new Error("The accepted dataset changed after review. Export the accepted samples again.");
    const validation = validateTrainingDataset(contents);
    if (!validation.ok || validation.format !== manifest.outputMapping.format) throw new Error("The accepted dataset is no longer valid for training.");
    const run = await this.readRun(manifest.runId);
    const accepted = this.admitted(run).admitted.map((sample) => manifestSample(sample));
    if (run.recipe.verifier && manifest.samples.some((sample) => sample.verification?.outcome !== "passed")) {
      throw new Error("This export contains a sample without a passing verifier record.");
    }
    if (run.recipe.verifier?.id !== manifest.verificationScope?.verifierId || (!run.recipe.verifier && manifest.verificationScope)
      || (run.recipe.verifier && manifest.verificationScope?.establishes !== syntheticVerifierEstablishes(run.recipe.verifier.id))
      || (run.recipe.verifier && canonicalJson(manifest.verificationScope) !== canonicalJson({ verifierId: run.recipe.verifier.id, establishes: syntheticVerifierEstablishes(run.recipe.verifier.id), ...repairScope(run.recipe) }))) {
      throw new Error("This export's verification scope no longer matches its recipe.");
    }
    if (run.recipeSHA256 !== manifest.recipeSHA256 || run.modelId !== manifest.modelId || run.seed !== manifest.seed || canonicalJson(accepted) !== canonicalJson(manifest.samples)) {
      throw new Error("Accepted sample provenance no longer matches this export.");
    }
    return manifest;
  }
}

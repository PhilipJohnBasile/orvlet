// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  curriculumCounts,
  curriculumReviewSchema,
  curriculumTrainingProblem,
  distillationAttestationSchema,
  distillationCurriculumSchema,
  distillationIdSchema,
  distillationReportSchema,
  type CurriculumReview,
  type DistillationAttestation,
  type DistillationCurriculum,
  type DistillationCurriculumView,
  type DistillationExperimentView,
  type DistillationReport,
  type TrainingJob,
  type TrainingRequest,
} from "@orvlet/shared/train-and-export";
import type { OrvletEngineModel } from "@orvlet/shared";
import type { ExportContext } from "./trainingExports.js";
import { readTrainingDataset } from "./trainingData.js";
import type { EndpointTeacherConfig } from "./teacherRouteRow1554.js";
import { hashRegularFile, readRegularFile } from "./trainingEvidenceFiles.js";

/**
 * Teacher-to-student distillation (rows 1552-1554, specs/teacher-distillation-v153.md). The worker
 * trains and measures; Main owns the experiment and curriculum folders, validates every file the
 * worker wrote against the public schemas, re-hashes every artifact a report names, and keeps the
 * user's review of teacher answers. A report or curriculum is never trusted on its own.
 */

const REPORT_LIMIT_BYTES = 8 * 1024 * 1024;
const CURRICULUM_LIMIT_BYTES = 64 * 1024 * 1024;

export function distillationRoots(trainingRoot: string) {
  return { experiments: join(trainingRoot, "distillation", "experiments"), curricula: join(trainingRoot, "distillation", "curricula") };
}

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

async function requireRegularFile(path: string, label: string): Promise<void> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`${label} was not found or is not a regular file.`);
}

async function readBoundedJson(path: string, limit: number, missing: string): Promise<{ value: unknown; sha256: string }> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new Error(missing);
  if (info.size > limit) throw new Error(`${path.split("/").at(-1)} is larger than the supported limit.`);
  const content = await readRegularFile(path);
  return { value: JSON.parse(content.toString("utf8")), sha256: sha256(content) };
}

export async function readDistillationReport(directory: string): Promise<{ report: DistillationReport; sha256: string }> {
  const { value, sha256: digest } = await readBoundedJson(join(directory, "report.json"), REPORT_LIMIT_BYTES, "The distillation run has no report.");
  const parsed = distillationReportSchema.safeParse(value);
  if (!parsed.success) throw new Error(`The distillation report does not match the report contract: ${parsed.error.issues[0]?.path.join(".") ?? ""} ${parsed.error.issues[0]?.message ?? "invalid"}`);
  return { report: parsed.data, sha256: digest };
}

function artifactPath(directory: string, relative: string): string {
  if (relative.startsWith("/") || relative.split("/").some((part) => part === ".." || part === "" || part === ".")) {
    throw new Error(`The report names an unsafe artifact path (${relative.slice(0, 80)}).`);
  }
  return join(directory, relative);
}

/** Re-hashes every artifact the report names and checks the bindings a completed run must carry. */
export async function attestDistillation(directory: string, now: () => number): Promise<DistillationAttestation> {
  const { report, sha256: reportSHA256 } = await readDistillationReport(directory);
  if (report.status !== "completed") throw new Error("Only a completed distillation run can be attested.");
  const named = report.artifacts ?? {};
  for (const required of ["adapter/adapters.safetensors", "adapter/adapter_config.json", "fused/config.json", "data/train.jsonl", "data/held-out.jsonl"]) {
    if (!named[required]) throw new Error(`The completed report does not bind ${required}.`);
  }
  if (!Object.keys(named).some((name) => /^fused\/model(?:-\d+-of-\d+)?\.safetensors$/u.test(name))) throw new Error("The completed report does not bind the fused export's weights.");
  if (!report.evaluation || !report.training || !report.data || !report.objective || !report.teacher || !report.student) throw new Error("The completed report is missing its training, data or held-out evaluation.");
  if (report.data.trainSHA256 !== named["data/train.jsonl"] || report.data.heldOutSHA256 !== named["data/held-out.jsonl"]) throw new Error("The report's data digests do not match the copied data files.");
  if (report.alignment === "probe-verified") {
    // An endpoint teacher (row 1554): no tokenizer files exist here; the probe checked token bytes.
    if (!report.teacherRoute || report.teacher.tokenizerSHA256 !== "none" || report.objective.label !== "on-policy-top-k-approximate-kl") throw new Error("The report's endpoint-teacher claims are incomplete.");
  } else if (report.teacher.tokenizerSHA256 !== report.student.tokenizerSHA256) throw new Error("The report claims identical alignment for different tokenizers.");
  const artifacts: Record<string, string> = {};
  for (const [relative, expected] of Object.entries(named)) {
    const actual = await hashRegularFile(artifactPath(directory, relative)).catch(() => {
      throw new Error(`${relative} is missing or is not a regular file.`);
    });
    if (actual !== expected) throw new Error(`${relative} does not match the digest the worker reported.`);
    artifacts[relative] = actual;
  }
  const attestation: DistillationAttestation = { format: "orvlet.distillation-attestation", version: 1, reportSHA256, artifacts, attestedAt: now() };
  await writeFile(join(directory, "attestation.json"), JSON.stringify(attestation, null, 2), { mode: 0o600 });
  return attestation;
}

export async function listDistillations(root: string): Promise<DistillationExperimentView[]> {
  const views: DistillationExperimentView[] = [];
  for (const id of await readdir(root).catch(() => [] as string[])) {
    if (!distillationIdSchema.safeParse(id).success) continue;
    const directory = join(root, id);
    try {
      const { report, sha256: reportSHA256 } = await readDistillationReport(directory);
      let attested = false;
      let problem: string | undefined = report.status === "completed" ? "Main has not attested this run." : "A run that did not complete has no artifacts to attest.";
      if (report.status === "completed") {
        try {
          const parsed = distillationAttestationSchema.safeParse(JSON.parse((await readRegularFile(join(directory, "attestation.json"))).toString("utf8")));
          if (parsed.success && parsed.data.reportSHA256 === reportSHA256) {
            attested = true;
            problem = undefined;
          } else if (parsed.success) problem = "The report changed after it was attested.";
        } catch {
          // Not attested; the problem above stands.
        }
      }
      views.push({ id, path: directory, report, attested, ...(problem ? { attestationProblem: problem } : {}) });
    } catch {
      continue;
    }
  }
  return views.sort((a, b) => b.report.createdAt.localeCompare(a.report.createdAt));
}

async function readCurriculum(directory: string): Promise<{ curriculum: DistillationCurriculum; sha256: string }> {
  const { value, sha256: digest } = await readBoundedJson(join(directory, "curriculum.json"), CURRICULUM_LIMIT_BYTES, "The curriculum has no teacher answers.");
  const parsed = distillationCurriculumSchema.safeParse(value);
  if (!parsed.success) throw new Error(`The curriculum does not match the curriculum contract: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  return { curriculum: parsed.data, sha256: digest };
}

async function readReview(directory: string): Promise<CurriculumReview> {
  const { value } = await readBoundedJson(join(directory, "review.json"), CURRICULUM_LIMIT_BYTES, "The curriculum has no review record.");
  return curriculumReviewSchema.parse(value);
}

export async function listCurricula(root: string): Promise<DistillationCurriculumView[]> {
  const views: (DistillationCurriculumView & { createdAt: number })[] = [];
  for (const id of await readdir(root).catch(() => [] as string[])) {
    if (!distillationIdSchema.safeParse(id).success) continue;
    const directory = join(root, id);
    try {
      const { curriculum, sha256: digest } = await readCurriculum(directory);
      const review = await readReview(directory);
      const meta = JSON.parse((await readRegularFile(join(directory, "meta.json"))).toString("utf8")) as { name?: unknown; createdAt?: unknown };
      views.push({
        id,
        name: typeof meta.name === "string" ? meta.name.slice(0, 120) : id,
        path: directory,
        curriculumSHA256: digest,
        curriculum,
        review,
        counts: curriculumCounts(curriculum, review),
        createdAt: typeof meta.createdAt === "number" ? meta.createdAt : 0,
      });
    } catch {
      continue;
    }
  }
  return views.sort((a, b) => b.createdAt - a.createdAt).map(({ createdAt: _createdAt, ...view }) => view);
}

async function removeUnder(root: string, id: string, label: string): Promise<void> {
  if (!distillationIdSchema.safeParse(id).success) throw new Error(`That ${label} name is not valid.`);
  const directory = join(root, id);
  if (!(await stat(directory).then(() => true, () => false))) throw new Error(`No ${label} with that name exists.`);
  await rm(directory, { recursive: true, force: true });
}
export const removeDistillation = (root: string, id: string) => removeUnder(root, id, "distillation run");
export const removeCurriculum = (root: string, id: string) => removeUnder(root, id, "curriculum");

const reviewDigest = (review: CurriculumReview) => sha256(JSON.stringify({ curriculumSHA256: review.curriculumSHA256, decisions: Object.entries(review.decisions).sort(([a], [b]) => a.localeCompare(b)) }));

/** Applies the user's decisions; refuses a review of a different curriculum version or unknown items. */
export async function reviewCurriculum(
  root: string,
  request: Extract<TrainingRequest, { op: "reviewDistillationCurriculum" }>,
  now: () => number,
): Promise<DistillationCurriculumView> {
  const directory = join(root, request.curriculumId);
  const { curriculum, sha256: digest } = await readCurriculum(directory);
  if (digest !== request.curriculumSHA256) throw new Error("This review names a different version of the curriculum; reload it and review again.");
  const review = await readReview(directory);
  if (review.curriculumSHA256 !== digest) throw new Error("The stored review belongs to a different curriculum version.");
  const known = new Set(curriculum.items.map((item) => item.id));
  const decisions = { ...review.decisions };
  for (const decision of request.decisions) {
    if (!known.has(decision.itemId)) throw new Error(`${decision.itemId} is not an item of this curriculum.`);
    decisions[decision.itemId] = decision.decision;
  }
  const next: CurriculumReview = { ...review, decisions, updatedAt: now() };
  const temporary = join(directory, ".review.json.partial");
  await writeFile(temporary, JSON.stringify(next, null, 2), { mode: 0o600 });
  await rename(temporary, join(directory, "review.json"));
  const view = (await listCurricula(root)).find((item) => item.id === request.curriculumId);
  if (!view) throw new Error("The curriculum could not be read back after the review.");
  return view;
}

function failureText(lines: readonly string[]): string | undefined {
  for (const line of [...lines].reverse()) {
    try {
      const value = JSON.parse(line) as { event?: string; message?: string };
      if (value.event === "error" && value.message) return value.message;
    } catch {
      continue;
    }
  }
  return undefined;
}

function progressLabel(line: string): string | undefined {
  try {
    const value = JSON.parse(line) as { event?: string; stage?: string; step?: number; steps?: number; loss?: number };
    if (value.event === "distillProgress" && typeof value.step === "number" && typeof value.steps === "number") {
      if (value.stage === "generate") return `Teacher answer ${value.step} of ${value.steps}`;
      return `Distillation step ${value.step} of ${value.steps}${typeof value.loss === "number" ? `, loss ${value.loss.toFixed(3)}` : ""}`;
    }
    if (value.event === "distillStage" && typeof value.stage === "string") {
      const labels: Record<string, string> = {
        load: "Loading the teacher and student",
        "load-teacher": "Loading the teacher",
        baseline: "Measuring the original student and the teacher on held-out tasks",
        train: "Training the student",
        save: "Saving the adapter",
        reload: "Reloading the adapter from disk and measuring it",
        export: "Fusing, reloading and measuring the exported model",
      };
      return labels[value.stage];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const modelRef = (model: OrvletEngineModel) => ({ modelId: model.id, path: model.path });
export type DistillationTeacher = OrvletEngineModel | { readonly kind: "endpoint-teacher"; readonly endpoint: EndpointTeacherConfig };
export const isEndpointTeacher = (teacher: DistillationTeacher): teacher is { readonly kind: "endpoint-teacher"; readonly endpoint: EndpointTeacherConfig } =>
  (teacher as { kind?: unknown }).kind === "endpoint-teacher";
const teacherRef = (teacher: DistillationTeacher) =>
  isEndpointTeacher(teacher) ? { modelId: `${teacher.endpoint.route}:${teacher.endpoint.model}`, endpoint: teacher.endpoint } : modelRef(teacher);

export interface DistillationJobInput {
  readonly experimentDirectory: string;
  /** A Library teacher, or an external teacher route prepared by `prepareTeacherRoute` (row 1554). */
  readonly teacher: DistillationTeacher;
  readonly student: OrvletEngineModel;
  readonly objective: Record<string, unknown>;
  readonly trainPath: string;
  readonly heldOutPath: string;
  readonly training: Record<string, unknown>;
  readonly curriculum?: Record<string, unknown>;
}

export async function assertDistillationFiles(paths: readonly string[]): Promise<void> {
  for (const path of paths) await requireRegularFile(path, path.split("/").at(-1) ?? "A data file");
}

/** Validates Distill training/held-out JSONL files independently against the completions contract. */
export async function assertDistillationCompletionsFiles(paths: readonly string[]): Promise<void> {
  for (const path of paths) {
    const label = path.split("/").at(-1) ?? "A data file";
    await requireRegularFile(path, label);
    const { validation } = await readTrainingDataset(path);
    if (!validation.ok) {
      throw new Error(`${label} is invalid: ${validation.errors[0]?.message ?? "invalid JSONL."}`);
    }
    if (validation.format !== "completions") {
      throw new Error(
        `${label} must be completions JSONL with non-empty "prompt" and "completion" strings (found ${validation.format ?? "unknown"}).`,
      );
    }
    if (validation.examples === 0 || validation.examples > 20_000) {
      throw new Error(`${label} must contain between 1 and 20,000 examples.`);
    }
  }
}

/** Runs one distillation; keeps a rejected report so Train can show why, attests a completed one. */
export async function runDistillationJob(context: ExportContext, job: TrainingJob, python: string, input: DistillationJobInput): Promise<void> {
  const jobDirectory = context.jobDirectory(job.id);
  const staging = join(jobDirectory, "experiment");
  await rm(staging, { recursive: true, force: true });
  const configPath = join(jobDirectory, "distill.json");
  await writeFile(
    configPath,
    JSON.stringify({
      experimentDirectory: staging,
      name: job.name,
      createdAt: new Date(context.now()).toISOString().replace(/\.\d+Z$/u, "Z"),
      objective: input.objective,
      ...(input.objective["kind"] === "on-policy" ? { onPolicy: input.objective["onPolicy"] } : {}),
      teacher: teacherRef(input.teacher),
      student: modelRef(input.student),
      data: { trainPath: input.trainPath, heldOutPath: input.heldOutPath },
      training: input.training,
      ...(input.curriculum ? { curriculum: input.curriculum } : {}),
    }),
    { mode: 0o600 },
  );
  const result = await context.runner.runStep(job.id, "Starting the distillation worker", python, ["-E", "-s", "-B", context.workerScript, "distill", configPath], {}, (line) => {
    const label = progressLabel(line);
    if (label) context.runner.setStep(job.id, label);
  });
  let report: DistillationReport | undefined;
  try {
    report = (await readDistillationReport(staging)).report;
  } catch {
    report = undefined;
  }
  const keep = async () => {
    await mkdir(join(input.experimentDirectory, ".."), { recursive: true, mode: 0o700 });
    await rm(input.experimentDirectory, { recursive: true, force: true });
    await rename(staging, input.experimentDirectory);
  };
  if (result.code !== 0 || report?.status !== "completed") {
    if (report) await keep();
    const reason =
      report?.rejections[0] ? `${report.rejections[0].code}: ${report.rejections[0].message}` : failureText(result.lines) ?? (result.spawnError ? `${python} could not be started: ${result.spawnError}` : `The distillation worker failed (${result.signal ? `signal ${result.signal}` : `exit code ${result.code ?? "unknown"}`}). The job's worker.log has the details.`);
    return context.finish(job.id, { error: reason });
  }
  try {
    await keep();
    await attestDistillation(input.experimentDirectory, context.now);
    context.finish(job.id, { outputPath: input.experimentDirectory });
  } catch (error) {
    context.finish(job.id, { error: `The distillation run could not be attested: ${error instanceof Error ? error.message : String(error)}` });
  }
}

export interface CurriculumJobInput {
  readonly curriculumDirectory: string;
  readonly teacher: OrvletEngineModel;
  readonly promptsPath: string;
  readonly generation: Record<string, unknown>;
}

/** Row 1552: the teacher answers every prompt; every item starts pending until the user reviews it. */
export async function runCurriculumJob(context: ExportContext, job: TrainingJob, python: string, input: CurriculumJobInput): Promise<void> {
  const jobDirectory = context.jobDirectory(job.id);
  const staging = join(jobDirectory, "curriculum");
  await rm(staging, { recursive: true, force: true });
  const configPath = join(jobDirectory, "distill-generate.json");
  await writeFile(configPath, JSON.stringify({ outputDirectory: staging, teacher: modelRef(input.teacher), promptsPath: input.promptsPath, generation: input.generation }), { mode: 0o600 });
  const result = await context.runner.runStep(job.id, "Starting the teacher", python, ["-E", "-s", "-B", context.workerScript, "distill-generate", configPath], {}, (line) => {
    const label = progressLabel(line);
    if (label) context.runner.setStep(job.id, label);
  });
  if (result.code !== 0) {
    await rm(staging, { recursive: true, force: true });
    return context.finish(job.id, { error: failureText(result.lines) ?? "The teacher could not generate the curriculum. The job's worker.log has the details." });
  }
  try {
    const { curriculum, sha256: digest } = await readCurriculum(staging);
    if (curriculum.teacher.modelId !== input.teacher.id) throw new Error("The curriculum names a different teacher than the one selected.");
    const review: CurriculumReview = { format: "orvlet.distillation-review", version: 1, curriculumSHA256: digest, decisions: {}, updatedAt: context.now() };
    await writeFile(join(staging, "review.json"), JSON.stringify(review, null, 2), { mode: 0o600 });
    await writeFile(join(staging, "meta.json"), JSON.stringify({ name: job.name, createdAt: context.now(), promptsPath: input.promptsPath }), { mode: 0o600 });
    await mkdir(join(input.curriculumDirectory, ".."), { recursive: true, mode: 0o700 });
    await rm(input.curriculumDirectory, { recursive: true, force: true });
    await rename(staging, input.curriculumDirectory);
    context.finish(job.id, { outputPath: input.curriculumDirectory, summary: `${curriculum.items.length} teacher answers are waiting for review.` });
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    context.finish(job.id, { error: `The curriculum could not be admitted: ${error instanceof Error ? error.message : String(error)}` });
  }
}

/**
 * Turns a fully reviewed curriculum into training data: only accepted items, bound to the
 * curriculum and review digests. Refuses pending items, nothing accepted, and held-out leakage.
 */
export async function prepareReviewedCurriculum(
  curriculaRoot: string,
  request: Extract<TrainingRequest, { op: "startSequenceDistillation" }>,
  outputPath: string,
): Promise<Record<string, unknown>> {
  const directory = join(curriculaRoot, request.curriculumId);
  const { curriculum, sha256: digest } = await readCurriculum(directory);
  if (digest !== request.curriculumSHA256) throw new Error("The curriculum changed since it was shown; reload it before training.");
  const review = await readReview(directory);
  const problem = curriculumTrainingProblem(curriculum, review, digest);
  if (problem) throw new Error(problem);
  const accepted = curriculum.items.filter((item) => review.decisions[item.id] === "accepted");
  const rejected = curriculum.items.filter((item) => review.decisions[item.id] === "rejected").length;
  const held = (await readRegularFile(request.heldOutPath)).toString("utf8");
  const normalise = (text: string) => text.replace(/\s+/gu, " ").trim().toLowerCase();
  const curriculumPrompts = new Set(curriculum.items.map((item) => normalise(item.prompt)));
  for (const line of held.split("\n")) {
    if (!line.trim()) continue;
    const prompt = (JSON.parse(line) as { prompt?: unknown }).prompt;
    if (typeof prompt === "string" && curriculumPrompts.has(normalise(prompt))) throw new Error(`A held-out prompt also appears in the curriculum (${prompt.slice(0, 80)}); held-out tasks must be separate.`);
  }
  await mkdir(join(outputPath, ".."), { recursive: true, mode: 0o700 });
  await writeFile(outputPath, accepted.map((item) => JSON.stringify({ prompt: item.prompt, completion: item.completion })).join("\n") + "\n", { mode: 0o600 });
  return {
    curriculumId: request.curriculumId,
    curriculumSHA256: digest,
    reviewSHA256: reviewDigest(review),
    accepted: accepted.length,
    rejected,
    generation: curriculum.generation,
    cost: curriculum.cost,
    teacher: curriculum.teacher,
  };
}

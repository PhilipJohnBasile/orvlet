// Run with: pnpm exec tsx --test tests/train-vision-language-product-row1557.test.ts
// specs/train-vision-language-adapters-row1557.md, "Product path": Main's supervisor and runner drive the
// vision-language worker protocol through a fake interpreter (no model, no MLX, no network): refusal
// before spawning, train then independent evaluation, stop, restart from iteration 0, crash, quit.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { assessPythonProbe, reduceVlmProgress, VLM_DEFAULT_HYPERPARAMETERS, type PythonProbe, type TrainingJob } from "../packages/shared/src/train-and-export/index.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-vlm-product-"));
after(() => rm(root, { recursive: true, force: true }));
const license = { spdx: "orvlet-generated-fixture", source: "generated" };
const jsonl = (rows: unknown[]) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;

async function fakePython(folder: string, mode: Record<string, unknown>): Promise<string> {
  await mkdir(folder, { recursive: true });
  const source = await readFile(new URL("./fixtures/fake-vlm-python.mjs", import.meta.url), "utf8");
  const path = join(folder, "python3");
  await writeFile(path, `#!${process.execPath}\n${source}`);
  await chmod(path, 0o755);
  await writeFile(join(folder, "fake-vlm-python.mode.json"), JSON.stringify(mode));
  return path;
}

async function harness(name: string, mode: Record<string, unknown> = {}, options: { textOnlyModel?: boolean; dataset?: "good" | "unlicensed" | "video" } = {}) {
  const base = join(root, name);
  const dataRoot = join(base, "data");
  const modelFolder = join(base, "model");
  await mkdir(modelFolder, { recursive: true });
  const config = options.textOnlyModel ? { model_type: "qwen3" } : { model_type: "qwen3_vl", vision_config: {}, image_token_id: 151655 };
  await writeFile(join(modelFolder, "config.json"), JSON.stringify(config));
  for (const file of ["tokenizer.json", "tokenizer_config.json", "preprocessor_config.json", "chat_template.jinja", "model.safetensors"]) await writeFile(join(modelFolder, file), "x");
  const datasetDirectory = join(base, "dataset");
  await mkdir(join(datasetDirectory, "images"), { recursive: true });
  const kind = options.dataset ?? "good";
  const imageRecord = (id: string) => ({ id, modality: kind === "video" ? "video-text" : "image-text", image: "images/a.png", prompt: "p", response: "r", license: kind === "unlicensed" ? { spdx: "proprietary", source: "x" } : license });
  const text = (id: string) => ({ id, modality: "text", prompt: "q", response: "a", license });
  await writeFile(join(datasetDirectory, "train.jsonl"), jsonl([imageRecord("t1"), imageRecord("t2"), text("r1")]));
  await writeFile(join(datasetDirectory, "eval-image.jsonl"), jsonl([imageRecord("e1")]));
  await writeFile(join(datasetDirectory, "eval-text.jsonl"), jsonl([text("x1")]));
  const python = await fakePython(join(base, "py"), mode);
  const worker = join(base, "orvlet_train.py");
  await writeFile(worker, "# fake\n");
  const models: OrvletEngineModel[] = [{ id: "orvlet/vlm", name: "vlm", source: "orvlet", format: "mlx", path: modelFolder, sizeBytes: 10, kind: "chat", readiness: "", quantization: "4bit" } as OrvletEngineModel];
  const supervisor = createTrainingSupervisor({
    dataRoot, workerScript: worker, converterScript: undefined, engineExecutable: null, env: process.env, logger: { info: () => {}, warn: () => {} },
    models: async () => models, modelsDirectory: async () => join(dataRoot, "models"), networkEnv: async () => ({}), totalMemoryBytes: 64 * 1024 ** 3,
    pythonCandidates: [], sampleAvailableMemory: async () => 50,
  });
  const hp = { ...VLM_DEFAULT_HYPERPARAMETERS, iterations: 4 };
  const start = (extra: Record<string, unknown> = {}) =>
    supervisor.handle({ op: "startVisionLanguageTraining", model: "orvlet/vlm", datasetDirectory, name: "colors", hyperparameters: hp, ...extra });
  const job = async (id: string) => (await supervisor.handle({ op: "state" })).state!.jobs.find((item) => item.id === id);
  const wait = async (id: string, states: readonly string[], predicate: (job: TrainingJob) => boolean = () => true, timeoutMs = 20_000) => {
    const started = Date.now();
    for (;;) {
      const current = await job(id);
      if (current && states.includes(current.state) && predicate(current)) return current;
      if (Date.now() - started > timeoutMs) throw new Error(`job ${id} stayed ${current?.state} (${current?.step ?? ""} ${current?.detail ?? ""})`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const jobFile = (id: string, name: string) => join(dataRoot, "training", "jobs", id, name);
  return { supervisor, python, dataRoot, datasetDirectory, start, job, wait, jobFile, hp };
}

test("refuses before spawning: no add-on, an interpreter without mlx-vlm, a text-only model, unlicensed and video data", async () => {
  const h = await harness("refuse", { vlm: false });
  assert.match((await h.start()).error ?? "", /Python add-on/u);
  assert.equal((await h.supervisor.handle({ op: "usePython", path: h.python })).ok, true);
  const noVlm = await h.start();
  assert.equal(noVlm.ok, false);
  assert.match(noVlm.error!, /mlx-vlm/u);
  await h.supervisor.dispose();

  const text = await harness("refuse-text", {}, { textOnlyModel: true });
  await text.supervisor.handle({ op: "usePython", path: text.python });
  assert.match((await text.start()).error!, /not-vision-language/u);
  assert.equal((await text.supervisor.handle({ op: "state" })).state!.jobs.length, 0, "a refused request leaves no job");
  await text.supervisor.dispose();

  const unlicensed = await harness("refuse-license", {}, { dataset: "unlicensed" });
  await unlicensed.supervisor.handle({ op: "usePython", path: unlicensed.python });
  assert.match((await unlicensed.start()).error!, /unlicensed-data/u);
  await unlicensed.supervisor.dispose();

  const video = await harness("refuse-video", {}, { dataset: "video" });
  await video.supervisor.handle({ op: "usePython", path: video.python });
  assert.match((await video.start()).error!, /unsupported-modality/u);
  await video.supervisor.dispose();

  const bad = await harness("refuse-hp");
  await bad.supervisor.handle({ op: "usePython", path: bad.python });
  const invalid = await bad.supervisor.handle({ op: "startVisionLanguageTraining", model: "orvlet/vlm", datasetDirectory: bad.datasetDirectory, name: "x", hyperparameters: { ...bad.hp, targetModules: ["vision_tower"] } });
  assert.equal(invalid.ok, false, "a vision-tower target is not a language linear projection");
  await bad.supervisor.dispose();
});

test("trains, then evaluates in a second process; the summary and verdict land on the job; one job at a time", async () => {
  const h = await harness("happy", { stepMs: 30 });
  await h.supervisor.handle({ op: "usePython", path: h.python });
  assert.equal((await h.supervisor.handle({ op: "state" })).state!.addon.assessment?.visionLanguage?.ok, true);
  const started = await h.start();
  assert.equal(started.ok, true, started.error);
  const id = started.jobId!;
  assert.match((await h.start()).error ?? "", /still running/u);
  const running = await h.wait(id, ["running"]);
  assert.equal(running.kind, "vlm");
  const done = await h.wait(id, ["completed"]);
  assert.equal(done.iteration, 4);
  assert.equal(done.visionLanguage?.passed, true);
  assert.equal(done.visionLanguage?.adapter.imageCorrect, 18);
  assert.equal(done.visionLanguage?.base.imageCorrect, 0);
  assert.match(done.detail!, /passed all four checks/u);
  assert.equal(done.outputPath, join(h.dataRoot, "adapters", id));
  assert.ok((await stat(join(done.outputPath!, "adapters.safetensors"))).isFile());
  assert.equal((await readFile(h.jobFile(id, "fake-vlm-train-attempts.txt"), "utf8")).length, 1);
  assert.equal((await readFile(h.jobFile(id, "fake-vlm-evaluate-attempts.txt"), "utf8")).length, 1);
  const trainJob = JSON.parse(await readFile(h.jobFile(id, "job.json"), "utf8"));
  assert.equal(trainJob.hyperparameters.iterations, 4);
  assert.equal(trainJob.adapterDirectory, done.outputPath);
  assert.equal(trainJob.replayResponses, "base-model", "the frozen recipe replays the base model's own answers");
  // The vision-language job is not an mlx-lm adapter: it never appears in the fuse/GGUF library.
  assert.equal((await h.supervisor.handle({ op: "state" })).state!.adapters.length, 0);
  await h.supervisor.dispose();
});

test("an evaluation that misses the thresholds completes the job but is never shown as passed", async () => {
  const h = await harness("eval-fail", { evaluation: "fail" });
  await h.supervisor.handle({ op: "usePython", path: h.python });
  const done = await h.wait((await h.start()).jobId!, ["completed"]);
  assert.equal(done.visionLanguage?.passed, false);
  assert.match(done.detail!, /did NOT pass/u);
  assert.match(done.detail!, /imageAccuracyGain/u);
  await h.supervisor.dispose();
});

test("a report whose checks disagree with its own counts, or a failed evaluation process, fails the job", async () => {
  const tampered = await harness("eval-tampered", { evaluation: "tampered" });
  await tampered.supervisor.handle({ op: "usePython", path: tampered.python });
  const failed = await tampered.wait((await tampered.start()).jobId!, ["failed"]);
  assert.match(failed.detail!, /disagrees with its own measurements/u);
  assert.equal(failed.visionLanguage, undefined);
  await tampered.supervisor.dispose();

  const broken = await harness("eval-error", { evaluation: "error" });
  await broken.supervisor.handle({ op: "usePython", path: broken.python });
  const errored = await broken.wait((await broken.start()).jobId!, ["failed"]);
  assert.match(errored.detail!, /fake evaluation failure/u);
  await broken.supervisor.dispose();
});

test("worker rejections and crashes fail the job with the reason; Resume reruns from iteration 0", async () => {
  const rejected = await harness("rejected", { reject: true });
  await rejected.supervisor.handle({ op: "usePython", path: rejected.python });
  const refused = await rejected.wait((await rejected.start()).jobId!, ["failed"]);
  assert.match(refused.detail!, /unsupported-architecture/u);
  await rejected.supervisor.dispose();

  const crash = await harness("crash", { crash: true, stepMs: 5 });
  await crash.supervisor.handle({ op: "usePython", path: crash.python });
  const id = (await crash.start()).jobId!;
  const failed = await crash.wait(id, ["failed"]);
  assert.match(failed.detail!, /ended without finishing \(exit code 139/u);
  assert.equal(failed.attempt, 1, "a crash is reported, never silently retried");
  await writeFile(join(crash.dataRoot, "..", "py", "fake-vlm-python.mode.json"), JSON.stringify({ stepMs: 5 }));
  assert.equal((await crash.supervisor.handle({ op: "resume", jobId: id })).ok, true);
  const done = await crash.wait(id, ["completed"]);
  assert.equal(done.attempt, 2);
  assert.equal(done.iteration, 4);
  assert.equal(done.visionLanguage?.passed, true);
  await crash.supervisor.dispose();
});

test("Stop ends training without evaluating or passing; Resume restarts the whole run and replaces the partial adapter", async () => {
  const h = await harness("stop", { stepMs: 40 });
  await h.supervisor.handle({ op: "usePython", path: h.python });
  const hp = { ...h.hp, iterations: 400 };
  const started = await h.start({ hyperparameters: hp });
  const id = started.jobId!;
  await h.wait(id, ["running"], (job) => (job.iteration ?? 0) >= 3);
  assert.equal((await h.supervisor.handle({ op: "pause", jobId: id })).ok, true);
  assert.equal((await h.job(id))?.state, "running", "vision-language jobs have no pause");
  await h.supervisor.handle({ op: "stop", jobId: id });
  const stopped = await h.wait(id, ["stopped"]);
  assert.equal(stopped.visionLanguage, undefined, "a stopped run is never evaluated or reported as passed");
  assert.ok((stopped.iteration ?? 0) < 400);
  const partial = await readFile(join(h.dataRoot, "adapters", id, "adapters.safetensors"), "utf8");
  assert.match(partial, /weights after \d+/u);
  await assert.rejects(readFile(h.jobFile(id, "fake-vlm-evaluate-attempts.txt")), "no evaluation process ran");
  // Restart: the saved request runs from iteration 0 and must finish all iterations to be evaluable.
  await writeFile(join(h.dataRoot, "..", "py", "fake-vlm-python.mode.json"), JSON.stringify({ stepMs: 1 }));
  assert.equal(JSON.parse(await readFile(h.jobFile(id, "vlm-request.json"), "utf8")).hyperparameters.iterations, 400, "Resume reuses the saved request");
  assert.equal((await h.supervisor.handle({ op: "resume", jobId: id })).ok, true);
  const restarted = await h.wait(id, ["running", "completed"]);
  assert.equal(restarted.attempt, 2);
  const done = await h.wait(id, ["completed"], () => true, 60_000);
  assert.equal(done.iteration, 400, "the restart ran every iteration from the start");
  assert.equal(done.visionLanguage?.completedIterations, 400);
  assert.equal(done.visionLanguage?.passed, true);
  assert.equal((await readFile(h.jobFile(id, "fake-vlm-train-attempts.txt"), "utf8")).length, 2);
  assert.match(await readFile(join(done.outputPath!, "adapters.safetensors"), "utf8"), /weights after 400/u);
  await h.supervisor.dispose();
});

test("Stop during evaluation ends that process quickly and reports nothing", async () => {
  const h = await harness("stop-eval", { evaluation: "slow" });
  await h.supervisor.handle({ op: "usePython", path: h.python });
  const id = (await h.start()).jobId!;
  await h.wait(id, ["running"], (job) => job.step === "Evaluating");
  const began = Date.now();
  await h.supervisor.handle({ op: "stop", jobId: id });
  const stopped = await h.wait(id, ["stopped"], () => true, 15_000);
  assert.ok(Date.now() - began < 12_000, "evaluation stops after a short grace, not the 60 s training grace");
  assert.equal(stopped.visionLanguage, undefined);
  await h.supervisor.dispose();
});

test("quitting interrupts a vision-language job; it can be resumed after a restart of Main", async () => {
  const h = await harness("quit", { stepMs: 50 });
  await h.supervisor.handle({ op: "usePython", path: h.python });
  const id = (await h.start({ hyperparameters: { ...h.hp, iterations: 400 } })).jobId!;
  await h.wait(id, ["running"]);
  await h.supervisor.dispose();
  const saved = JSON.parse(await readFile(join(h.dataRoot, "training", "jobs.json"), "utf8")) as TrainingJob[];
  assert.equal(saved.find((job) => job.id === id)?.state, "interrupted");
  await writeFile(join(h.dataRoot, "..", "py", "fake-vlm-python.mode.json"), JSON.stringify({ stepMs: 1 }));
  const second = createTrainingSupervisor({
    dataRoot: h.dataRoot, workerScript: join(h.dataRoot, "..", "orvlet_train.py"), converterScript: undefined, engineExecutable: null, env: process.env,
    logger: { info: () => {}, warn: () => {} },
    models: async () => [{ id: "orvlet/vlm", name: "vlm", source: "orvlet", format: "mlx", path: join(h.dataRoot, "..", "model"), sizeBytes: 10, kind: "chat", readiness: "", quantization: "4bit" } as OrvletEngineModel],
    modelsDirectory: async () => join(h.dataRoot, "models"), networkEnv: async () => ({}), totalMemoryBytes: 64 * 1024 ** 3, pythonCandidates: [], sampleAvailableMemory: async () => 50,
  });
  assert.equal((await second.handle({ op: "resume", jobId: id })).ok, true);
  const started = Date.now();
  for (;;) {
    const job = (await second.handle({ op: "state" })).state!.jobs.find((item) => item.id === id)!;
    if (job.state === "completed") {
      assert.equal(job.visionLanguage?.passed, true);
      break;
    }
    assert.ok(Date.now() - started < 60_000, `job stayed ${job.state}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await second.dispose();
});

test("removing a stopped job deletes its partial adapter; a finished adapter stays", async () => {
  const h = await harness("remove", { stepMs: 30 });
  await h.supervisor.handle({ op: "usePython", path: h.python });
  const done = await h.wait((await h.start()).jobId!, ["completed"]);
  await h.supervisor.handle({ op: "removeJob", jobId: done.id });
  assert.ok((await stat(done.outputPath!)).isDirectory(), "a finished adapter stays");
  const second = await h.start({ hyperparameters: { ...h.hp, iterations: 400 } });
  await h.wait(second.jobId!, ["running"]);
  await h.supervisor.handle({ op: "stop", jobId: second.jobId! });
  await h.wait(second.jobId!, ["stopped"]);
  await h.supervisor.handle({ op: "removeJob", jobId: second.jobId! });
  await assert.rejects(stat(join(h.dataRoot, "adapters", second.jobId!)));
  await h.supervisor.dispose();
});

test("the probe assessment reports vision-language training only when mlx and mlx-vlm are installed", () => {
  const probe = (packages: Record<string, string | null>, machine = "arm64"): PythonProbe => ({
    event: "probe", protocol: 1, python: "3.14.6", executable: "/p", prefix: "/", virtualEnvironment: true, machine, packages,
  });
  assert.equal(assessPythonProbe(probe({ mlx: "0.32.2", "mlx-lm": "0.31.3", "mlx-vlm": "0.6.13" })).visionLanguage?.ok, true);
  const missing = assessPythonProbe(probe({ mlx: "0.32.2", "mlx-lm": "0.31.3", "mlx-vlm": null })).visionLanguage;
  assert.equal(missing?.ok, false);
  assert.match(missing?.reason ?? "", /mlx-vlm/u);
  assert.equal(assessPythonProbe(probe({ mlx: "0.32.2", "mlx-vlm": "0.6.13" }, "x86_64")).visionLanguage?.ok, false);
});

test("vision-language progress ignores stale attempts and other job kinds", () => {
  const job: TrainingJob = { id: "a-1", kind: "vlm", name: "a", state: "running", createdAt: 1, updatedAt: 1, attempt: 2 };
  const progress = { iteration: 3, iterations: 10, trainLoss: 1.5, peakMemoryBytes: 7, elapsedSeconds: 2 };
  const next = reduceVlmProgress(job, { attempt: 2, ...progress }, 5);
  assert.deepEqual(next.trainLoss, [{ iteration: 3, loss: 1.5 }]);
  assert.equal(next.iteration, 3);
  assert.equal(reduceVlmProgress(job, { attempt: 1, ...progress }, 5), job, "an older attempt is ignored");
  assert.equal(reduceVlmProgress({ ...job, state: "stopping" }, { attempt: 2, ...progress }, 5).iteration, undefined, "no progress after Stop was requested");
  assert.equal(reduceVlmProgress({ ...job, kind: "train" }, { attempt: 2, ...progress }, 5).iteration, undefined);
});

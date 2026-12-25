// Model Studio through Main's training supervisor with a fake trainer (rows 2808-2811, 2815-2817, 2822, 2823): the plan on
// a started job, the saved recipe and the lineage graph, the licence gate and model card, a signed bundle publish and
// import, a sweep with a known winner, the idle-only setting and the build plan. No real Python, model or network is used.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { presetHyperparameters, type TrainingJob } from "../packages/shared/src/train-and-export/index.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-studio-supervisor-"));
after(() => rm(root, { recursive: true, force: true }));
const LINE = "orvlet/base";
const license = (category: "permissive" | "non-commercial" | "unknown") => ({ id: `${category}-1`, name: `${category} licence`, category, requiresAcceptance: false, summary: "" });

async function harness(category: "permissive" | "non-commercial" | "unknown") {
  const dir = await mkdtemp(join(root, "h-"));
  const dataRoot = join(dir, "data");
  const modelFolder = join(dir, "base-model");
  await mkdir(modelFolder, { recursive: true });
  await writeFile(join(modelFolder, "config.json"), JSON.stringify({ model_type: "llama", hidden_size: 64, num_hidden_layers: 2, intermediate_size: 128, vocab_size: 1000 }));
  await writeFile(join(modelFolder, "tokenizer.json"), "{}");
  await writeFile(join(modelFolder, "model.safetensors"), "weights");
  const folder = join(dir, "py");
  await mkdir(folder, { recursive: true });
  const python = join(folder, "python3");
  await writeFile(python, `#!${process.execPath}\n${await readFile(new URL("./fixtures/fake-train-python.mjs", import.meta.url), "utf8")}`);
  await chmod(python, 0o755);
  await writeFile(join(folder, "fake-train-python.mode.json"), JSON.stringify({ validate: true }));
  const worker = join(dir, "orvlet_train.py");
  await writeFile(worker, "# fake\n");
  const dataset = join(dir, "dataset.jsonl");
  await writeFile(dataset, `${Array.from({ length: 24 }, (_, i) => JSON.stringify({ messages: [{ role: "user", content: `Question ${i}?` }, { role: "assistant", content: `Answer ${i}.` }] })).join("\n")}\n`);
  const models: OrvletEngineModel[] = [{ id: LINE, name: "Base model", source: "orvlet", format: "mlx", path: modelFolder, sizeBytes: 8000, kind: "chat", readiness: "", license: license(category) }];
  let idle: number | undefined = 1000;
  const supervisor = createTrainingSupervisor({
    dataRoot, workerScript: worker, converterScript: undefined, engineExecutable: null, env: process.env, logger: { info: () => {}, warn: () => {} },
    models: async () => models, modelsDirectory: async () => join(dataRoot, "models"), networkEnv: async () => ({}), totalMemoryBytes: 64 * 1024 ** 3,
    pythonCandidates: [], sampleAvailableMemory: async () => 50, sampleIdleSeconds: () => idle,
  } as never);
  assert.equal((await supervisor.handle({ op: "usePython", path: python })).ok, true);
  const hp = { ...presetHyperparameters("quick"), iterations: 4, saveEvery: 2, batchSize: 4, stepsPerEval: 2 };
  const wait = async (id: string) => {
    for (let tries = 0; tries < 400; tries += 1) {
      const job = (await supervisor.handle({ op: "state" })).state!.jobs.find((item: TrainingJob) => item.id === id);
      if (job && ["completed", "failed", "stopped"].includes(job.state)) return job;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("job did not finish");
  };
  return { supervisor, dir, dataRoot, dataset, hp, wait, setIdle: (value: number | undefined) => { idle = value; } };
}

test("a started job saves its plan and recipe; the plan comes back, the lineage graph is derived, and a replay is judged", async () => {
  const h = await harness("permissive");
  const planned = await h.supervisor.handle({ op: "planTraining", model: LINE, hyperparameters: h.hp });
  assert.equal(planned.ok, true, planned.error);
  assert.equal(planned.trainingPlan!.throughputBasis, "rough-default");
  const started = await h.supervisor.handle({ op: "startTraining", model: LINE, datasetPath: h.dataset, name: "support", hyperparameters: h.hp });
  assert.equal(started.ok, true, started.error);
  const job = await h.wait(started.jobId!);
  assert.equal(job.state, "completed");
  assert.ok(job.plan && job.plan.predictedTotalSeconds > 0, "the plan is saved on the job");
  const recipe = JSON.parse(await readFile(join(h.dataRoot, "training", "jobs", job.id, "recipe.json"), "utf8"));
  assert.equal(recipe.model, LINE);
  assert.ok((await stat(recipe.datasetSnapshot)).isFile());
  const graph = (await h.supervisor.handle({ op: "lineageGraph" })).lineage!.graph;
  assert.deepEqual(graph.nodes.map((n) => n.kind).sort(), ["adapter", "data", "model", "run"]);
  assert.equal(graph.nodes.find((n) => n.kind === "run")!.replayable, true);
  const replay = await h.supervisor.handle({ op: "replayStep", jobId: job.id });
  assert.equal(replay.ok, true, replay.error);
  const replayJob = await h.wait(replay.lineage!.replayJobId!);
  assert.equal(replayJob.state, "completed");
  let verdicts = (await h.supervisor.handle({ op: "lineageGraph" })).lineage!.replays;
  for (let tries = 0; tries < 200 && verdicts.length === 0; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    verdicts = (await h.supervisor.handle({ op: "lineageGraph" })).lineage!.replays;
  }
  assert.equal(verdicts.length, 1);
  assert.ok(["byte-identical", "measured-equal", "differs"].includes(verdicts[0]!.verdict));
  await h.supervisor.dispose();
});

test("the licence gate refuses a commercial derived model of a non-commercial parent and writes a card otherwise", async () => {
  const h = await harness("non-commercial");
  assert.equal((await h.supervisor.handle({ op: "getLicenceUse" })).licenceUse, "personal");
  const first = await h.supervisor.handle({ op: "startTraining", model: LINE, datasetPath: h.dataset, name: "ok-one", hyperparameters: h.hp });
  assert.equal(first.ok, true, first.error);
  await h.wait(first.jobId!);
  const card = await h.supervisor.handle({ op: "modelCard", adapterId: first.jobId! });
  assert.equal(card.ok, true, card.error);
  assert.equal(card.modelCard!.verdict.outcome, "allow");
  assert.match(card.modelCard!.markdown, /## Data sources/u);
  assert.equal((await h.supervisor.handle({ op: "setLicenceUse", use: "commercial" })).licenceUse, "commercial");
  const refused = await h.supervisor.handle({ op: "startTraining", model: LINE, datasetPath: h.dataset, name: "refused", hyperparameters: h.hp });
  assert.equal(refused.ok, false);
  assert.match(refused.error!, /blocked: The parent's licence is non-commercial/u);
  const bundleRefused = await h.supervisor.handle({ op: "publishBundle", source: { kind: "adapter", id: first.jobId! }, destination: { kind: "folder", path: h.dir } });
  assert.equal(bundleRefused.ok, false);
  await h.supervisor.handle({ op: "setLicenceUse", use: "personal" });
  await h.supervisor.dispose();
});

test("a signed bundle publishes to a registry and imports after the adapter is removed", async () => {
  const h = await harness("permissive");
  const started = await h.supervisor.handle({ op: "startTraining", model: LINE, datasetPath: h.dataset, name: "bundled", hyperparameters: h.hp });
  const job = await h.wait(started.jobId!);
  const registry = join(h.dir, "registry");
  await mkdir(registry);
  const published = await h.supervisor.handle({ op: "publishBundle", source: { kind: "adapter", id: job.id }, destination: { kind: "registry", path: registry } });
  assert.equal(published.ok, true, published.error);
  assert.equal((await h.supervisor.handle({ op: "listRegistry", path: registry })).registryEntries!.length, 1);
  const inspected = await h.supervisor.handle({ op: "inspectBundle", path: published.studioBundle!.path });
  assert.equal(inspected.bundleInspection!.ok, true, inspected.bundleInspection!.problems.join(";"));
  await rm(join(h.dataRoot, "adapters", job.id), { recursive: true, force: true });
  const imported = await h.supervisor.handle({ op: "importBundle", path: published.studioBundle!.path, trustSigner: false });
  assert.equal(imported.ok, true, imported.error);
  assert.ok((await stat(join(h.dataRoot, "adapters", job.id, "adapters.safetensors"))).isFile());
  await h.supervisor.dispose();
});

test("a sweep runs the cells one at a time, keeps only the winner's adapter and names it", async () => {
  const h = await harness("permissive");
  const started = await h.supervisor.handle({ op: "startSweep", model: LINE, datasetPath: h.dataset, name: "sw", hyperparameters: h.hp, grid: { learningRate: [0.0002, 0.0001, 0.0004] }, keepAll: false });
  assert.equal(started.ok, true, started.error);
  let record = started.sweeps![0]!;
  for (let tries = 0; tries < 800 && record.state === "running"; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    record = (await h.supervisor.handle({ op: "listSweeps" })).sweeps![0]!;
  }
  assert.equal(record.state, "completed", JSON.stringify(record.cells));
  assert.equal(record.winner, 2, "the lowest learning rate has the lowest fake held-out loss");
  const kept = record.cells.filter((cell) => cell.adapterKept).map((cell) => cell.index);
  assert.deepEqual(kept, [2]);
  assert.ok((await stat(join(h.dataRoot, "adapters", record.cells[1]!.jobId!))).isDirectory());
  await assert.rejects(stat(join(h.dataRoot, "adapters", record.cells[0]!.jobId!)));
  await h.supervisor.dispose();
});

test("idle-only settings persist, the build plan reads the machine, and resources report memory", async () => {
  const h = await harness("permissive");
  const set = await h.supervisor.handle({ op: "setBackgroundTraining", settings: { idleOnly: true, idleSeconds: 30 } });
  assert.equal(set.backgroundTraining!.idleOnly, true);
  assert.equal(set.backgroundTraining!.userActive, false, "an idle reading of 1000 s is above the 30 s threshold");
  h.setIdle(3);
  assert.equal((await h.supervisor.handle({ op: "getBackgroundTraining" })).backgroundTraining!.userActive, true);
  const plan = await h.supervisor.handle({ op: "buildPlan", goal: "make it better at answering our support tickets" });
  assert.equal(plan.buildPlan!.intent, "improve");
  assert.equal(plan.buildPlan!.steps.find((s) => s.id === "train")!.status, "ready");
  const resources = await h.supervisor.handle({ op: "studioResources" });
  assert.equal(resources.studioResources!.totalMemoryBytes, 64 * 1024 ** 3);
  await h.supervisor.dispose();
});

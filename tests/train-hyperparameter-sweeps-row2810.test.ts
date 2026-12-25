// Row 2810 (specs/model-studio-sweep-row2810.md, the canonical contract after the 2026-11-04 resolution
// recorded in specs/train-hyperparameter-sweeps-row-2810.md): a bounded grid of fine-tunes runs one at a
// time through Main's supervisor (fake trainer process), is ranked on the held-out loss, and keeps only
// the winner's adapter unless asked. No real Python, model or network is used.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  SWEEP_MAX_CELLS,
  expandSweepGrid,
  presetHyperparameters,
  sweepGridProblem,
  sweepRecordSchema,
  sweepWinner,
  type SweepRecord,
} from "../packages/shared/src/train-and-export/index.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-sweep-test-"));
after(() => rm(root, { recursive: true, force: true }));

const chat = (user: string, answer: string) => JSON.stringify({ messages: [{ role: "user", content: user }, { role: "assistant", content: answer }] });
const base = { ...presetHyperparameters("quick"), iterations: 4, saveEvery: 2, batchSize: 4, learningRate: 1e-4, rank: 8 };

async function harness(name: string, mode: Record<string, unknown>) {
  const dataRoot = join(root, name, "data");
  const modelFolder = join(root, name, "base-model");
  await mkdir(modelFolder, { recursive: true });
  await writeFile(join(modelFolder, "config.json"), JSON.stringify({
    model_type: "qwen3", hidden_size: 1024, num_hidden_layers: 28, intermediate_size: 3072, vocab_size: 151_936, quantization: { group_size: 64, bits: 4 },
  }));
  await writeFile(join(modelFolder, "model.safetensors"), "x".repeat(1000));
  const pythonFolder = join(root, name, "py");
  await mkdir(pythonFolder, { recursive: true });
  const python = join(pythonFolder, "python3");
  await writeFile(python, `#!${process.execPath}\n${await readFile(new URL("./fixtures/fake-train-python.mjs", import.meta.url), "utf8")}`);
  await chmod(python, 0o755);
  await writeFile(join(pythonFolder, "fake-train-python.mode.json"), JSON.stringify({ stepMs: 5, validation: true, ...mode }));
  const worker = join(root, name, "orvlet_train.py");
  await writeFile(worker, "# fake\n");
  const dataset = join(root, name, "data.jsonl");
  await writeFile(dataset, Array.from({ length: 20 }, (_, index) => chat(`Q${index}?`, "A")).join("\n") + "\n");
  const models: OrvletEngineModel[] = [{ id: "orvlet/base", name: "base", source: "orvlet", format: "mlx", path: modelFolder, sizeBytes: 1000, kind: "chat", readiness: "", quantization: "4bit" }];
  const supervisor = createTrainingSupervisor({
    dataRoot, workerScript: worker, converterScript: undefined, engineExecutable: null, env: process.env,
    logger: { info: () => {}, warn: () => {} }, models: async () => models, modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}), totalMemoryBytes: 64 * 1024 ** 3, pythonCandidates: [], sweepPollMs: 10,
    backoff: { failureWindowMs: 60_000, maxFailuresInWindow: 3, healthyAfterMs: 60_000, initialDelayMs: 50 },
    sampleAvailableMemory: async () => 50,
  });
  assert.equal((await supervisor.handle({ op: "usePython", path: python })).ok, true);
  return { supervisor, dataRoot, dataset };
}

async function sweepDone(h: Awaited<ReturnType<typeof harness>>, id: string): Promise<SweepRecord> {
  const started = Date.now();
  for (;;) {
    const sweep = (await h.supervisor.handle({ op: "listSweeps" })).sweeps?.find((item) => item.id === id);
    if (sweep && sweep.state !== "running") return sweep;
    if (Date.now() - started > 90_000) throw new Error(`sweep stayed ${sweep?.state}: ${JSON.stringify(sweep?.cells)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const adapterIds = async (h: Awaited<ReturnType<typeof harness>>) =>
  (await h.supervisor.handle({ op: "state" })).state!.adapters.map((adapter) => adapter.record.id);

// ── Pure rules ──

test("the grid expands distinct values in a fixed order, is bounded, and refuses a sweep that varies nothing", () => {
  assert.deepEqual(
    expandSweepGrid({ batchSize: [2, 2, 4] }).map((cell) => cell.batchSize),
    [2, 4],
  );
  assert.equal(expandSweepGrid({}).length, 1);
  assert.match(sweepGridProblem({})!, /at least one/u);
  assert.match(sweepGridProblem({ rank: [8] })!, /at least two/u);
  assert.match(sweepGridProblem({ learningRate: [1e-5, 2e-5, 3e-5], rank: [2, 4, 8] })!, new RegExp(`bounded to ${SWEEP_MAX_CELLS}`, "u"));
});

test("the winner is the completed cell with the lowest held-out loss; ties keep the earlier cell and failures never win", () => {
  const cell = (index: number, state: "completed" | "failed", heldOutLoss?: number) => ({ index, settings: {}, state, ...(heldOutLoss !== undefined ? { heldOutLoss } : {}) });
  assert.equal(sweepWinner([cell(1, "completed", 1.5), cell(2, "completed", 1.1), cell(3, "failed", 0.1), cell(4, "completed", 1.1)]), 2);
  assert.equal(sweepWinner([cell(1, "failed"), cell(2, "completed")]), undefined);
});

// ── Supervisor with a fake trainer ──

test("a sweep runs one fine-tune at a time, compares the held-out loss and keeps only the winner's adapter", async () => {
  const h = await harness("winner", {});
  // The fake held-out loss is lowest at learning rate 3e-4, rank 16, batch 4.
  const started = await h.supervisor.handle({ op: "startSweep", model: "orvlet/base", datasetPath: h.dataset, name: "lr-sweep", hyperparameters: base, grid: { learningRate: [1e-5, 3e-4, 1e-3], rank: [8, 16] }, keepAll: false });
  assert.equal(started.ok, true, started.error);
  const id = started.sweeps![0]!.id;
  const other = await h.supervisor.handle({ op: "startSweep", model: "orvlet/base", datasetPath: h.dataset, name: "again", hyperparameters: base, grid: { rank: [4, 8] }, keepAll: false });
  assert.equal(other.ok, false, "a second sweep is refused while one runs");

  // Sample the job list while the sweep runs: never more than one active fine-tune, and a user job is refused.
  let maxActive = 0;
  let sawRunning = false;
  const sampler = setInterval(() => void h.supervisor.handle({ op: "state" }).then((result) => {
    const active = result.state!.jobs.filter((job) => ["queued", "running", "pausing", "restarting"].includes(job.state)).length;
    maxActive = Math.max(maxActive, active);
    if (active > 0) sawRunning = true;
  }), 5);
  const sweep = await sweepDone(h, id);
  clearInterval(sampler);
  assert.ok(sawRunning, "the sweep actually ran jobs");
  assert.ok(maxActive <= 1, `max active ${maxActive}`);
  assert.equal(sweep.state, "completed", JSON.stringify(sweep.cells));
  assert.equal(sweep.cells.length, 6);
  assert.ok(sweep.cells.every((cell) => cell.state === "completed" && cell.heldOutLoss !== undefined));
  const winner = sweep.cells.find((cell) => cell.index === sweep.winner)!;
  assert.deepEqual(winner.settings, { learningRate: 3e-4, rank: 16 });
  assert.equal(winner.heldOutLoss, Math.min(...sweep.cells.map((cell) => cell.heldOutLoss!)));
  assert.deepEqual(sweep.cells.filter((cell) => cell.adapterKept).map((cell) => cell.index), [winner.index]);
  assert.deepEqual(await adapterIds(h), [winner.jobId]);
  for (const cell of sweep.cells) if (cell.index !== winner.index) assert.equal(existsSync(join(h.dataRoot, "adapters", cell.jobId!)), false);
  // The record is durable and valid: one file holding every sweep.
  const stored = (JSON.parse(await readFile(join(h.dataRoot, "training", "studio", "sweeps.json"), "utf8")) as { records: unknown[] }).records;
  assert.deepEqual(sweepRecordSchema.parse(stored.find((item) => (item as { id: string }).id === sweep.id)), sweep);
  await h.supervisor.dispose();
});

test("keepAll keeps every run's adapter and still names the winner", async () => {
  const h = await harness("keep-all", {});
  const started = await h.supervisor.handle({ op: "startSweep", model: "orvlet/base", datasetPath: h.dataset, name: "keep", hyperparameters: base, grid: { learningRate: [1e-4, 3e-4] }, keepAll: true });
  assert.equal(started.ok, true, started.error);
  const sweep = await sweepDone(h, started.sweeps![0]!.id);
  assert.equal(sweep.state, "completed");
  assert.equal(sweep.winner, 2, "3e-4 has the lowest fake held-out loss");
  assert.equal((await adapterIds(h)).length, 2);
  assert.ok(sweep.cells.every((cell) => cell.adapterKept === true));
  await h.supervisor.dispose();
});

test("a run without a held-out evaluation fails its cell, keeps its adapter and cannot win", async () => {
  // Batch size 2 gets no held-out examples in the fake, so that run reports no held-out evaluation.
  const h = await harness("no-heldout", { validationExamples: { "2": 0 } });
  const started = await h.supervisor.handle({ op: "startSweep", model: "orvlet/base", datasetPath: h.dataset, name: "batch", hyperparameters: base, grid: { batchSize: [2, 4, 8] }, keepAll: false });
  assert.equal(started.ok, true, started.error);
  const sweep = await sweepDone(h, started.sweeps![0]!.id);
  assert.equal(sweep.state, "completed");
  const excluded = sweep.cells.find((cell) => cell.settings.batchSize === 2)!;
  assert.equal(excluded.state, "failed");
  assert.match(excluded.error ?? "", /no held-out evaluation/u);
  assert.equal(sweep.cells.find((cell) => cell.index === sweep.winner)!.settings.batchSize, 4);
  // Only completed cells are pruned: the winner's and the failed cell's adapters remain.
  assert.deepEqual([...await adapterIds(h)].sort(), [excluded.jobId!, sweep.cells.find((cell) => cell.index === sweep.winner)!.jobId!].sort());
  await h.supervisor.dispose();
});

test("with no held-out data in any run there is no winner, the sweep fails and every adapter is kept", async () => {
  const h = await harness("none", { validation: false });
  const started = await h.supervisor.handle({ op: "startSweep", model: "orvlet/base", datasetPath: h.dataset, name: "none", hyperparameters: base, grid: { rank: [4, 8] }, keepAll: false });
  assert.equal(started.ok, true, started.error);
  const sweep = await sweepDone(h, started.sweeps![0]!.id);
  assert.equal(sweep.state, "failed");
  assert.equal(sweep.winner, undefined);
  assert.ok(sweep.cells.every((cell) => cell.state === "failed"));
  assert.equal((await adapterIds(h)).length, 2);
  await h.supervisor.dispose();
});

test("stopping stops the active run, stops the rest and still ranks the finished cells", async () => {
  const h = await harness("cancel", { stepMs: 40 });
  const started = await h.supervisor.handle({ op: "startSweep", model: "orvlet/base", datasetPath: h.dataset, name: "cancel", hyperparameters: { ...base, iterations: 6 }, grid: { rank: [4, 8, 16] }, keepAll: false });
  assert.equal(started.ok, true, started.error);
  const id = started.sweeps![0]!.id;
  for (;;) {
    const sweep = (await h.supervisor.handle({ op: "listSweeps" })).sweeps!.find((item) => item.id === id)!;
    if (sweep.cells[0]!.state === "completed" && sweep.cells[1]!.state === "running") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  // A user job cannot take the training slot from the sweep's active run.
  const second = await h.supervisor.handle({ op: "startTraining", model: "orvlet/base", datasetPath: h.dataset, name: "other", hyperparameters: base });
  assert.match(second.error ?? "", /still running/u);
  assert.equal((await h.supervisor.handle({ op: "stopSweep", sweepId: id })).ok, true);
  const sweep = await sweepDone(h, id);
  assert.equal(sweep.state, "stopped");
  assert.deepEqual(sweep.cells.map((cell) => cell.state), ["completed", "stopped", "stopped"]);
  // The shipped stop finishes ranking among completed cells (the one finished cell wins and keeps its adapter).
  assert.equal(sweep.winner, 1);
  assert.ok((await adapterIds(h)).includes(sweep.cells[0]!.jobId!));
  await h.supervisor.dispose();
});

test("an invalid grid is refused before anything starts", async () => {
  const h = await harness("invalid", {});
  const tooMany = await h.supervisor.handle({ op: "startSweep", model: "orvlet/base", datasetPath: h.dataset, name: "many", hyperparameters: base, grid: { learningRate: [1e-5, 2e-5, 3e-5], rank: [2, 4, 8] }, keepAll: false });
  assert.equal(tooMany.ok, false, `9 cells exceed the bound of ${SWEEP_MAX_CELLS}`);
  const single = await h.supervisor.handle({ op: "startSweep", model: "orvlet/base", datasetPath: h.dataset, name: "one", hyperparameters: base, grid: { rank: [8] }, keepAll: false });
  assert.equal(single.ok, false, "one value is nothing to compare");
  const jobs = (await h.supervisor.handle({ op: "state" })).state!.jobs;
  assert.equal(jobs.length, 0, "a refused sweep starts no job");
  await h.supervisor.dispose();
});

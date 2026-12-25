// Row 2810 (specs/model-studio-sweep-row2810.md): grid expansion and bounds, held-out winner choice, and the
// runner: one run at a time, winner's adapter kept, others removed unless keepAll, failures never win.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  expandSweepGrid,
  presetHyperparameters,
  startSweepRequestSchema,
  sweepGridProblem,
  sweepWinner,
  type TrainingJob,
} from "../packages/shared/src/train-and-export/index.ts";
import { SweepRunner } from "../packages/desktop/src/main/training/studioSweepRow2810.ts";

const base = () => ({ ...presetHyperparameters("quick") });
const request = (grid: object, extra: object = {}) => ({ op: "startSweep", model: "m", datasetPath: "/data/train.jsonl", name: "sw", hyperparameters: base(), grid, ...extra });

test("grid expands in a fixed order, drops duplicates and is bounded", () => {
  assert.deepEqual(expandSweepGrid({ learningRate: [1e-4, 2e-4], rank: [4, 8] }).map((c) => [c.learningRate, c.rank]), [[1e-4, 4], [1e-4, 8], [2e-4, 4], [2e-4, 8]]);
  assert.equal(expandSweepGrid({ rank: [4, 4, 8] }).length, 2);
  assert.match(sweepGridProblem({})!, /at least one/);
  assert.match(sweepGridProblem({ rank: [4] })!, /at least two/);
  assert.match(sweepGridProblem({ learningRate: [1e-4, 2e-4, 3e-4], rank: [1, 2, 3] })!, /bounded to 8/);
  assert.equal(startSweepRequestSchema.safeParse(request({ rank: [4, 8] })).success, true);
  assert.equal(startSweepRequestSchema.safeParse(request({ rank: [4] })).success, false);
  assert.equal(startSweepRequestSchema.safeParse({ ...request({ rank: [4, 8] }), preparedDatasetId: "3d6f0c5e-2a3b-4c4d-8e9f-0123456789ab" }).success, false);
  assert.equal(startSweepRequestSchema.safeParse(request({ rank: [4, 8] }, { hyperparameters: { ...base(), method: "dpo" } })).success, false);
});

test("the winner is the completed cell with the lowest held-out loss; failures and missing losses never win", () => {
  const cell = (index: number, state: "completed" | "failed", heldOutLoss?: number) => ({ index, settings: {}, state, ...(heldOutLoss !== undefined ? { heldOutLoss } : {}) });
  assert.equal(sweepWinner([cell(1, "completed", 2), cell(2, "completed", 1.5), cell(3, "failed", 0.1), cell(4, "completed", 1.5)]), 2);
  assert.equal(sweepWinner([cell(1, "failed")]), undefined);
});

test("the runner runs cells one at a time, ranks on held-out loss and removes the losers' adapters", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sweep-"));
  try {
    const jobs = new Map<string, TrainingJob>();
    const losses = new Map([["sw-1", 2.0], ["sw-2", 1.2], ["sw-3", 1.6]]);
    const started: string[] = [];
    const removed: string[] = [];
    let current: string | undefined;
    const runner = new SweepRunner({
      file: join(dir, "sweeps.json"),
      now: () => 1,
      tickMs: 10,
      logger: { warn() {} },
      startJob: async (r) => {
        assert.equal(current, undefined, "a second job started while one was running");
        current = r.name;
        started.push(`${r.name}:${r.hyperparameters.learningRate}`);
        jobs.set(r.name, { id: r.name, kind: "train", state: "running", name: r.name, validLoss: [{ iteration: 10, loss: losses.get(r.name)! }] } as unknown as TrainingJob);
        setTimeout(() => { jobs.set(r.name, { ...jobs.get(r.name)!, state: "completed" }); current = undefined; }, 30);
        return r.name;
      },
      job: (id) => jobs.get(id),
      busy: () => current !== undefined,
      stopJob: async () => {},
      deleteAdapter: async (id) => { removed.push(id); },
    });
    const parsed = startSweepRequestSchema.parse(request({ learningRate: [1e-4, 2e-4, 3e-4] }));
    await runner.start(parsed);
    const deadline = Date.now() + 5000;
    while ((await runner.list())[0]?.state === "running" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    const [record] = await runner.list();
    runner.dispose();
    assert.equal(record!.state, "completed");
    assert.equal(record!.winner, 2);
    assert.deepEqual(started, ["sw-1:0.0001", "sw-2:0.0002", "sw-3:0.0003"]);
    assert.deepEqual(removed.sort(), ["sw-1", "sw-3"]);
    assert.deepEqual(record!.cells.map((c) => c.adapterKept), [false, true, false]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("keepAll removes nothing, and a run without a held-out evaluation fails instead of winning", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sweep-"));
  try {
    const jobs = new Map<string, TrainingJob>();
    const removed: string[] = [];
    const runner = new SweepRunner({
      file: join(dir, "sweeps.json"), now: () => 1, tickMs: 10, logger: { warn() {} },
      startJob: async (r) => {
        jobs.set(r.name, { id: r.name, kind: "train", state: "completed", name: r.name, ...(r.name === "k-1" ? {} : { validLoss: [{ iteration: 5, loss: 1 }] }) } as unknown as TrainingJob);
        return r.name;
      },
      job: (id) => jobs.get(id), busy: () => false, stopJob: async () => {}, deleteAdapter: async (id) => { removed.push(id); },
    });
    await runner.start(startSweepRequestSchema.parse(request({ rank: [4, 8] }, { name: "k", keepAll: true })));
    const deadline = Date.now() + 5000;
    while ((await runner.list())[0]?.state === "running" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    const [record] = await runner.list();
    runner.dispose();
    assert.equal(record!.winner, 2);
    assert.equal(record!.cells[0]!.state, "failed");
    assert.deepEqual(removed, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

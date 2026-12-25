// Rows 2822 and 2823 (specs/model-studio-workspace-row2822.md, specs/model-studio-build-plan-row2823.md): the workspace
// groups real records with state and next step; the build plan classifies a goal and marks each step ready, needing a
// download, or unsupported from the machine's real capabilities.
import assert from "node:assert/strict";
import test from "node:test";
import { buildStudioWorkspace, classifyGoal, describeStudioResources, planFromGoal, presetHyperparameters, type TrainingJob } from "../packages/shared/src/train-and-export/index.ts";

const GIB = 1024 ** 3;
const sha = (c: string) => c.repeat(64);
const job = (id: string, extra: object = {}) => ({ id, name: id, kind: "train", state: "completed", datasetName: "d.jsonl", datasetSHA256: sha("d"), createdAt: 1, hyperparameters: presetHyperparameters("quick"), ...extra }) as unknown as TrainingJob;

test("the workspace lists data, runs, models, evals and registry with state and next step", () => {
  const sections = buildStudioWorkspace({
    jobs: [job("a1", { createdAt: 2, iteration: 100, iterations: 100 }), job("a2", { state: "failed" }), job("f1", { kind: "fuse", outputPath: "/m/f1", createdAt: 3 })],
    adapters: [{ record: { id: "a1", name: "Support v1", baseModel: "base", finalValidLoss: 1.234 } as never, sizeBytes: 1, path: "/a" }],
    lifecycle: { stageRecords: [{ artifactId: "a1", stage: "candidate", at: 1, reason: "new" }], driftDecisions: [], evaluationRecords: [], classicalArtifacts: [] },
  });
  const byId = Object.fromEntries(sections.map((s) => [s.id, s.items]));
  assert.equal(byId.data!.length, 1);
  assert.match(byId.data![0]!.detail!, /3 jobs/);
  assert.deepEqual(byId.runs!.map((r) => r.id), ["f1", "a1", "a2"]);
  assert.equal(byId.runs!.find((r) => r.id === "a1")!.next?.anchor, "train-adapter");
  assert.equal(byId.runs!.find((r) => r.id === "a2")!.next?.anchor, "train-new");
  assert.equal(byId.runs!.find((r) => r.id === "f1")!.next?.anchor, "train-quantize-mlx");
  assert.ok(byId.models!.some((m) => m.id === "a1" && /1\.234/.test(m.detail!)));
  assert.ok(byId.models!.some((m) => m.id === "derived:f1"));
  assert.equal(byId.registry![0]!.state, "candidate");
});

test("resources read as plain sentences", () => {
  const lines = describeStudioResources({ totalMemoryBytes: 64 * GIB, engine: { running: true, model: "Qwen", footprintBytes: 6 * GIB }, trainingPeakBytes: 4 * GIB, trainingJob: "job-1" });
  assert.deepEqual(lines, ["This Mac has 64.0 GiB of memory.", "The Orvlet Engine is running with Qwen and uses 6.0 GiB.", "job-1 has peaked at 4.0 GiB."]);
});

test("goals classify into the six outcome cards", () => {
  const cases: [string, string][] = [
    ["make it better at answering our support tickets", "improve"], ["make the model smaller so it fits on my laptop", "shrink"], ["merge my two adapters", "merge"],
    ["compare these two models", "evaluate"], ["convert it to GGUF", "convert"], ["train a tiny model from scratch", "scratch"], ["something unrelated", "improve"],
  ];
  for (const [goal, intent] of cases) assert.equal(classifyGoal(goal).intent, intent, goal);
});

test("every step is ready, needs a download, or is unsupported according to this machine", () => {
  const full = { trainingReady: true, engineAvailable: true, converterAvailable: true, totalMemoryBytes: 64 * GIB, localModels: [{ id: "small", bytes: 1 * GIB }, { id: "big", bytes: 8 * GIB }] };
  const ready = planFromGoal("make it better at support tickets", full);
  assert.equal(ready.ready, true);
  assert.deepEqual(ready.steps.map((s) => s.area), ["data", "method", "method", "evaluation", "threshold"]);
  assert.match(ready.steps[1]!.title, /big/);

  const noAddon = planFromGoal("make it better at support tickets", { ...full, trainingReady: false });
  assert.equal(noAddon.ready, false);
  assert.equal(noAddon.steps.find((s) => s.id === "train")!.status, "needs-download");
  assert.match(noAddon.summary, /needs a download/);

  const noModels = planFromGoal("fine-tune a model", { ...full, localModels: [] });
  assert.equal(noModels.steps.find((s) => s.id === "base")!.status, "needs-download");

  const tiny = planFromGoal("fine-tune a model", { ...full, totalMemoryBytes: 8 * GIB, localModels: [{ id: "huge", bytes: 40 * GIB }] });
  assert.equal(tiny.steps.find((s) => s.id === "base")!.status, "unsupported");
  assert.match(tiny.steps.find((s) => s.id === "base")!.reason!, /too large/);

  const noEngine = planFromGoal("make the model smaller", { ...full, engineAvailable: false });
  assert.equal(noEngine.steps.find((s) => s.id === "quantize")!.status, "unsupported");
});

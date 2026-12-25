// Row 2815 (specs/model-studio-lineage-row2815.md): the graph is derived from real records with their hashes,
// focus keeps only an adapter's ancestry and descendants, and a replay is judged byte-identical, measured-equal or different.
import assert from "node:assert/strict";
import test from "node:test";
import { buildLineageGraph, canonicalRecipeJson, judgeReplay, presetHyperparameters, type TrainingJob } from "../packages/shared/src/train-and-export/index.ts";

const sha = (c: string) => c.repeat(64);
const job = (id: string, extra: object = {}) => ({ id, name: id, kind: "train", state: "completed", hyperparameters: presetHyperparameters("quick"), ...extra }) as unknown as TrainingJob;
const adapter = (id: string, data = sha("d"), loss: number | null = 1.5) => ({ id, name: id, baseModel: "base", datasetName: "d.jsonl", datasetSHA256: data, adapterSHA256: sha(id === "a1" ? "a" : "b"), finalValidLoss: loss });

test("graph links base model and data to run to adapter to derived outputs and evaluations", () => {
  const graph = buildLineageGraph({
    jobs: [job("a1"), job("f1", { kind: "fuse", adapterId: "a1", baseModel: "base", outputPath: "/models/f1" })],
    adapters: [adapter("a1")],
    evaluations: [{ id: "e1", adapterId: "a1", label: "loss on set", score: 1.2 }],
    recipes: new Set(["a1"]),
    recipeHashes: { a1: sha("r") },
  });
  const ids = graph.nodes.map((n) => n.id).sort();
  assert.deepEqual(ids, ["adapter:a1", `data:${sha("d")}`, "derived:f1", "eval:e1", "model:base", "run:a1"]);
  assert.deepEqual(graph.edges.map((e) => `${e.from}>${e.to}`).sort(), ["adapter:a1>derived:f1", "adapter:a1>eval:e1", `data:${sha("d")}>run:a1`, "model:base>run:a1", "run:a1>adapter:a1"]);
  const run = graph.nodes.find((n) => n.id === "run:a1")!;
  assert.equal(run.replayable, true);
  assert.equal(run.hashes.recipe, sha("r"));
  assert.equal(graph.nodes.find((n) => n.id === "adapter:a1")!.hashes.adapter, sha("a"));
});

test("a job without a saved recipe is not replayable and focus keeps one adapter's neighbourhood only", () => {
  const input = { jobs: [job("a1"), job("a2")], adapters: [adapter("a1"), adapter("a2", sha("e"))], evaluations: [], recipes: new Set(["a1"]) };
  const all = buildLineageGraph(input);
  assert.equal(all.nodes.find((n) => n.id === "run:a2")!.replayable, false);
  const focus = buildLineageGraph({ ...input, focusAdapterId: "a2" });
  assert.ok(focus.nodes.some((n) => n.id === "adapter:a2") && !focus.nodes.some((n) => n.id === "adapter:a1"));
  assert.ok(focus.nodes.some((n) => n.id === "model:base"), "the shared base is an ancestor of a2");
});

test("the canonical recipe is key-order independent", () => {
  const base = { format: "orvlet.studio-recipe", version: 1, jobId: "j", model: "m", datasetSHA256: sha("d"), name: "n", hyperparameters: presetHyperparameters("quick") } as const;
  const reordered = { hyperparameters: { ...base.hyperparameters }, name: "n", datasetSHA256: sha("d"), model: "m", jobId: "j", version: 1, format: "orvlet.studio-recipe" } as unknown as typeof base;
  assert.equal(canonicalRecipeJson(base as never), canonicalRecipeJson(reordered as never));
});

test("replay judgement", () => {
  assert.equal(judgeReplay({ adapterSHA256: sha("a"), finalValidLoss: 1 }, { adapterSHA256: sha("a"), finalValidLoss: 5 }).verdict, "byte-identical");
  assert.equal(judgeReplay({ adapterSHA256: sha("a"), finalValidLoss: 1 }, { adapterSHA256: sha("b"), finalValidLoss: 1.01 }).verdict, "measured-equal");
  assert.equal(judgeReplay({ adapterSHA256: sha("a"), finalValidLoss: 1 }, { adapterSHA256: sha("b"), finalValidLoss: 1.1 }).verdict, "differs");
  assert.equal(judgeReplay({ adapterSHA256: sha("a"), finalValidLoss: null }, { adapterSHA256: sha("b"), finalValidLoss: 1 }).verdict, "differs");
});

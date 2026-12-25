// Rows 2815 and 2816 (specs/model-lineage-and-card-rows-2815-2816.md): the licence check, the generated
// card, the lineage graph and replay of recorded steps. A fake engine and a fake Python stand in for the
// real ones; no model, network or Electron is used.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  assessDerivationLicense,
  buildDerivedModelCard,
  compareLineageReplay,
  lineageGraph,
  lineageNodeId,
  lineageReplayPlan,
  modelLineageSchema,
  presetHyperparameters,
  type ModelLineage,
  type TrainingJob,
} from "../packages/shared/src/train-and-export/index.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";
import { hashTrainingModelDirectory } from "../packages/desktop/src/main/training/trainingEvidenceFiles.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-lineage-test-"));
after(() => rm(root, { recursive: true, force: true }));

type License = NonNullable<OrvletEngineModel["license"]>;
const license = (id: string, category: License["category"], summary = ""): License => ({ id, name: id, category, requiresAcceptance: false, summary });

// ── Licence check ──

test("row 2816: permissive allows, non-commercial and unknown warn, restrictive blocks until acknowledged, no-derivatives always blocks", () => {
  const permissive = { id: "a/permissive", license: license("apache-2.0", "permissive") };
  assert.equal(assessDerivationLicense([permissive], "create").verdict, "allow");
  assert.equal(assessDerivationLicense([permissive], "export").findings.length, 0);

  const nonCommercial = { id: "b/nc", license: license("cc-by-nc-4.0", "non-commercial") };
  const nc = assessDerivationLicense([nonCommercial], "create");
  assert.equal(nc.verdict, "warn");
  assert.match(nc.findings[0]!.message, /non-commercial use only/u);

  assert.equal(assessDerivationLicense([{ id: "c/none", license: null }], "create").verdict, "warn");
  assert.equal(assessDerivationLicense([{ id: "c/unknown", license: license("x", "unknown") }], "export").verdict, "warn");

  const copyleft = { id: "d/gpl", license: license("gpl-3.0", "copyleft") };
  assert.equal(assessDerivationLicense([copyleft], "create").verdict, "allow");
  assert.equal(assessDerivationLicense([copyleft], "export").verdict, "warn");

  const restrictive = { id: "e/restricted", license: license("custom-research", "restrictive", "Research use only.") };
  const blocked = assessDerivationLicense([restrictive], "create");
  assert.equal(blocked.verdict, "block");
  assert.equal(blocked.findings[0]!.overridable, true);
  const acknowledged = assessDerivationLicense([restrictive], "create", [blocked.findings[0]!.acknowledgeKey]);
  assert.equal(acknowledged.verdict, "warn");
  assert.equal(acknowledged.findings[0]!.acknowledged, true);

  const noDerivatives = { id: "f/nd", license: license("cc-by-nd-4.0", "restrictive") };
  const nd = assessDerivationLicense([noDerivatives], "export", [assessDerivationLicense([noDerivatives], "export").findings[0]!.acknowledgeKey]);
  assert.equal(nd.verdict, "block", "an acknowledgement cannot lift a no-derivatives licence");
  assert.equal(nd.findings[0]!.overridable, false);

  // The strictest parent decides.
  assert.equal(assessDerivationLicense([permissive, nonCommercial, restrictive], "create").verdict, "block");
  assert.equal(assessDerivationLicense([permissive, nonCommercial], "create").verdict, "warn");
});

// ── Lineage record, graph and card ──

function sampleLineage(): ModelLineage {
  const base = { kind: "base" as const, label: "org/base", recipe: { model: "org/base" }, parents: [], sha256: "a".repeat(64), hashReason: null, createdAt: "2026-10-31T00:00:00.000Z", scores: [] };
  const data = { ...base, kind: "data" as const, label: "notes.jsonl", recipe: { name: "notes.jsonl" }, sha256: "b".repeat(64) };
  const train = { ...base, kind: "train" as const, label: "Fine-tune notes", recipe: { op: "startTraining" }, sha256: "c".repeat(64), scores: [] };
  const quant = { ...base, kind: "quantize" as const, label: "Quantize", recipe: { op: "quantizeMlx", model: "org/base", bits: 4, groupSize: 64 }, sha256: "d".repeat(64) };
  const evaluate = {
    ...base, kind: "evaluate" as const, label: "Held-out evaluation", recipe: { metric: "sft-token-negative-log-likelihood" }, sha256: "e".repeat(64),
    scores: [
      { metric: "sft-token-negative-log-likelihood", subject: "base model", value: 2.5, unit: "nats/token", reason: null },
      { metric: "sft-token-negative-log-likelihood", subject: "reloaded fused model", value: null, unit: "nats/token", reason: "No held-out split." },
    ],
  };
  const nodes = [
    { ...base, id: "base-1" },
    { ...data, id: "data-1" },
    { ...train, id: "train-1", parents: ["base-1", "data-1"] },
    { ...quant, id: "quantize-1", parents: ["train-1", "base-1"] },
    { ...evaluate, id: "evaluate-1", parents: ["quantize-1"] },
  ];
  return {
    format: "orvlet.model-lineage", version: 1, model: "derived", head: "quantize-1", nodes,
    parentModels: [{ id: "org/base", nodeId: "base-1", license: { id: "apache-2.0", name: "Apache 2.0", link: null, category: "permissive", summary: "Permissive." } }],
    dataSources: [{ name: "notes.jsonl", sha256: "b".repeat(64), nodeId: "data-1" }],
    licenseCheck: assessDerivationLicense([{ id: "org/base", license: license("apache-2.0", "permissive") }], "create"),
    createdAt: "2026-10-31T00:00:00.000Z",
  };
}

test("row 2815: the record validates, its graph orders data to model, and ids are stable", () => {
  const lineage = modelLineageSchema.parse(sampleLineage());
  const graph = lineageGraph(lineage);
  assert.deepEqual(graph.nodes.map((node) => [node.id, node.depth]), [["base-1", 0], ["data-1", 0], ["train-1", 1], ["quantize-1", 2], ["evaluate-1", 3]]);
  assert.ok(graph.edges.some((edge) => edge.from === "train-1" && edge.to === "quantize-1"));
  assert.equal(lineageNodeId("quantize", { bits: 4 }, ["x"], "f".repeat(64)), lineageNodeId("quantize", { bits: 4 }, ["x"], "f".repeat(64)));
  assert.notEqual(lineageNodeId("quantize", { bits: 4 }, ["x"], null), lineageNodeId("quantize", { bits: 3 }, ["x"], null));
  const outOfOrder = sampleLineage();
  outOfOrder.nodes.reverse();
  assert.equal(modelLineageSchema.safeParse(outOfOrder).success, false, "a parent must come first");
  const missingHead = { ...sampleLineage(), head: "nope" };
  assert.equal(modelLineageSchema.safeParse(missingHead).success, false);
});

test("row 2816: the card lists parents with licences, data sources, recipes, measured scores and the licence check", () => {
  const card = buildDerivedModelCard(sampleLineage());
  assert.match(card, /## Parent models/u);
  assert.match(card, /\| org\/base \| Apache 2\.0 \| permissive \| Permissive\. \|/u);
  assert.match(card, /notes\.jsonl \(SHA-256 b{64}\)/u);
  assert.match(card, /quantize: Quantize \(op=quantizeMlx, model=org\/base, bits=4, groupSize=64\), output SHA-256 d{64}/u);
  assert.match(card, /\| base model \| sft-token-negative-log-likelihood \| 2\.5 \| nats\/token \|/u);
  assert.match(card, /not measured \(No held-out split\.\)/u);
  assert.match(card, /Result when this model was created: allow\./u);
  assert.equal(buildDerivedModelCard(sampleLineage()), card, "the card is deterministic");
  const noScores = sampleLineage();
  noScores.nodes = noScores.nodes.filter((node) => node.kind !== "evaluate");
  assert.match(buildDerivedModelCard(noScores), /No scores were measured for this model\./u);
});

test("row 2815: replay plans rebuild the request from the recipe and say what is missing", () => {
  const lineage = sampleLineage();
  const quantize = lineageReplayPlan(lineage, "quantize-1");
  assert.equal(quantize.replayable, true);
  assert.equal(quantize.expectation, "byte-identical");
  assert.deepEqual(quantize.request, { op: "quantizeMlx", model: "org/base", bits: 4, groupSize: 64 });
  assert.equal(lineageReplayPlan(lineage, "evaluate-1").replayable, false);
  assert.equal(lineageReplayPlan(lineage, "missing").replayable, false);
  const recipe = { ...lineage, nodes: lineage.nodes.map((node) => (node.id === "quantize-1" ? { ...node, recipe: { op: "quantizeMlxRecipe", model: "org/base", recipeSha256: "1".repeat(64) } } : node)) };
  assert.deepEqual(lineageReplayPlan(recipe, "quantize-1").needs, ["recipePath"]);
});

test("row 2815: a replay is byte-identical, measured-equal, different or unverifiable", () => {
  const score = (value: number | null) => ({ metric: "m", subject: "s", value, unit: "u", reason: value === null ? "n/a" : null });
  const same = "1".repeat(64);
  const other = "2".repeat(64);
  assert.equal(compareLineageReplay({ nodeId: "n", expectedSha256: same, actualSha256: same, expectedScores: [], actualScores: [] }).result, "byte-identical");
  assert.equal(compareLineageReplay({ nodeId: "n", expectedSha256: same, actualSha256: other, expectedScores: [score(2.5)], actualScores: [score(2.5004)] }).result, "measured-equal");
  assert.equal(compareLineageReplay({ nodeId: "n", expectedSha256: same, actualSha256: other, expectedScores: [score(2.5)], actualScores: [score(2.9)] }).result, "different");
  assert.equal(compareLineageReplay({ nodeId: "n", expectedSha256: same, actualSha256: other, expectedScores: [], actualScores: [] }).result, "different");
  assert.equal(compareLineageReplay({ nodeId: "n", expectedSha256: null, actualSha256: other, expectedScores: [score(null)], actualScores: [score(1)] }).result, "unverifiable");
});

// ── Main: enforcement, records and replay with a fake engine and a fake Python ──

async function harness(name: string, models: OrvletEngineModel[], options: { python?: boolean } = {}) {
  const dataRoot = join(root, name, "data");
  await mkdir(join(root, name), { recursive: true });
  const engine = join(root, name, "engine");
  await writeFile(
    engine,
    `#!/bin/sh\nif [ "$1" = quantize-mlx ]; then mkdir -p "$5" && printf '{"q":"%s"}' "$7" > "$5/config.json" && printf 'weights-%s' "$7" > "$5/model.safetensors"; echo '{"object":"orvlet.quantize-mlx"}'; exit 0; fi\nexit 3\n`,
  );
  await chmod(engine, 0o755);
  const worker = join(root, name, "orvlet_train.py");
  await writeFile(worker, "# fake\n");
  let python = "";
  if (options.python) {
    python = join(root, name, "py", "python3");
    await mkdir(join(root, name, "py"), { recursive: true });
    const source = await readFile(new URL("./fixtures/fake-train-python.mjs", import.meta.url), "utf8");
    await writeFile(python, `#!${process.execPath}\n${source}`);
    await chmod(python, 0o755);
    await writeFile(join(root, name, "py", "fake-train-python.mode.json"), JSON.stringify({ stepMs: 5 }));
  }
  const supervisor = createTrainingSupervisor({
    dataRoot, workerScript: worker, converterScript: undefined, engineExecutable: engine, env: process.env,
    logger: { info: () => {}, warn: () => {} },
    models: async () => models, modelsDirectory: async () => join(dataRoot, "models"), networkEnv: async () => ({}),
    totalMemoryBytes: 64 * 1024 ** 3,
    backoff: { failureWindowMs: 60_000, maxFailuresInWindow: 3, healthyAfterMs: 60_000, initialDelayMs: 50 },
    pythonCandidates: [], sampleAvailableMemory: async () => 50,
  });
  return { supervisor, dataRoot, python };
}

async function waitForJob(h: Awaited<ReturnType<typeof harness>>, id: string): Promise<TrainingJob> {
  const started = Date.now();
  for (;;) {
    const job = (await h.supervisor.handle({ op: "state" })).state?.jobs.find((item) => item.id === id);
    if (job && ["completed", "failed"].includes(job.state)) return job;
    if (Date.now() - started > 20_000) throw new Error(`job ${id} stayed ${job?.state}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function mlxModel(name: string, id: string, licenseRecord: License | undefined, content = "base"): Promise<OrvletEngineModel> {
  const path = join(root, "library", name);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "config.json"), JSON.stringify({ model_type: "qwen3", hidden_size: 64, num_hidden_layers: 2, intermediate_size: 128, vocab_size: 1000 }));
  await writeFile(join(path, "model.safetensors"), content);
  return { id, name, source: "huggingface", format: "mlx", path, sizeBytes: 10, kind: "chat", readiness: "", ...(licenseRecord ? { license: licenseRecord } : {}) };
}

test("row 2816: Main blocks, warns and records the licence check when creating a quantized model", async () => {
  const permissive = await mlxModel("permissive", "org/permissive", license("apache-2.0", "permissive"));
  const nonCommercial = await mlxModel("nc", "org/nc", license("cc-by-nc-4.0", "non-commercial"));
  const restrictive = await mlxModel("restricted", "org/restricted", license("custom-research", "restrictive", "Research use only."));
  const noDerivatives = await mlxModel("nd", "org/nd", license("cc-by-nd-4.0", "restrictive"));
  const h = await harness("licence", [permissive, nonCommercial, restrictive, noDerivatives]);

  // Permissive: runs, writes the record and the card.
  const ok = await h.supervisor.handle({ op: "quantizeMlx", model: "org/permissive", name: "perm q4", bits: 4, groupSize: 64 });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.licenseCheck, undefined, "nothing to say for a permissive parent");
  assert.equal((await waitForJob(h, ok.jobId!)).state, "completed");
  const output = join(h.dataRoot, "models", "perm-q4");
  const files = await readdir(output);
  assert.ok(files.includes(".orvlet-lineage.json") && files.includes(".orvlet-model-card.md"));
  const lineage = modelLineageSchema.parse(JSON.parse(await readFile(join(output, ".orvlet-lineage.json"), "utf8")));
  assert.deepEqual(lineage.nodes.map((node) => node.kind), ["base", "quantize"]);
  assert.equal(lineage.nodes[1]!.sha256, await hashTrainingModelDirectory(output), "the step hash is the model tree hash, sidecars excluded");
  assert.deepEqual(lineage.parentModels.map((parent) => [parent.id, parent.license?.category]), [["org/permissive", "permissive"]]);
  const card = await readFile(join(output, ".orvlet-model-card.md"), "utf8");
  assert.match(card, /org\/permissive/u);
  assert.match(card, /op=quantizeMlx, model=org\/permissive, bits=4, groupSize=64/u);

  // Non-commercial: warned, runs, the warning is in the result and the card.
  const warned = await h.supervisor.handle({ op: "quantizeMlx", model: "org/nc", name: "nc q4", bits: 4 });
  assert.equal(warned.ok, true, warned.error);
  assert.equal(warned.licenseCheck?.verdict, "warn");
  await waitForJob(h, warned.jobId!);
  assert.match(await readFile(join(h.dataRoot, "models", "nc-q4", ".orvlet-model-card.md"), "utf8"), /warn: .*non-commercial use only/u);

  // Restrictive: blocked without an acknowledgement, no job and no folder; allowed with it.
  const blocked = await h.supervisor.handle({ op: "quantizeMlx", model: "org/restricted", name: "res q4", bits: 4 });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error!, /restrictive licence/u);
  assert.equal(blocked.licenseCheck?.verdict, "block");
  assert.equal(await stat(join(h.dataRoot, "models", "res-q4")).then(() => true, () => false), false);
  assert.equal((await h.supervisor.handle({ op: "state" })).state!.jobs.some((job) => job.baseModel === "org/restricted"), false, "no job was created");
  const acknowledged = await h.supervisor.handle({ op: "quantizeMlx", model: "org/restricted", name: "res q4", bits: 4, acknowledgeLicenses: [blocked.licenseCheck!.findings[0]!.acknowledgeKey] });
  assert.equal(acknowledged.ok, true, acknowledged.error);
  await waitForJob(h, acknowledged.jobId!);
  assert.match(await readFile(join(h.dataRoot, "models", "res-q4", ".orvlet-model-card.md"), "utf8"), /\(acknowledged by the user\)/u);

  // No derivatives: refused even with its own acknowledgement key.
  const nd = await h.supervisor.handle({ op: "quantizeMlx", model: "org/nd", name: "nd q4", bits: 4 });
  const ndTry = await h.supervisor.handle({ op: "quantizeMlx", model: "org/nd", name: "nd q4", bits: 4, acknowledgeLicenses: [nd.licenseCheck!.findings[0]!.acknowledgeKey] });
  assert.equal(nd.ok, false);
  assert.equal(ndTry.ok, false);
  assert.match(ndTry.error!, /forbids derivative works/u);
  await h.supervisor.dispose();
});

test("row 2815: a quantize of a quantized model extends the lineage, and a recorded step replays byte-identically", async () => {
  const base = await mlxModel("chain-base", "org/chain", license("apache-2.0", "permissive"), "chain-weights");
  const h = await harness("chain", [base]);
  const first = await h.supervisor.handle({ op: "quantizeMlx", model: "org/chain", name: "chain q4", bits: 4, groupSize: 64 });
  assert.equal(first.ok, true, first.error);
  await waitForJob(h, first.jobId!);
  const firstPath = join(h.dataRoot, "models", "chain-q4");
  const derived = { ...(await mlxModel("chain-q4-entry", "orvlet/chain-q4", license("apache-2.0", "permissive"))), path: firstPath };

  // Rebuild the supervisor with the derived model listed so it can be quantized again.
  await h.supervisor.dispose();
  const h2 = await harness("chain", [base, derived]);
  const second = await h2.supervisor.handle({ op: "quantizeMlx", model: "orvlet/chain-q4", name: "chain q4 q3", bits: 3, groupSize: 64 });
  assert.equal(second.ok, true, second.error);
  await waitForJob(h2, second.jobId!);
  const secondPath = join(h2.dataRoot, "models", "chain-q4-q3");
  const secondLineage = modelLineageSchema.parse(JSON.parse(await readFile(join(secondPath, ".orvlet-lineage.json"), "utf8")));
  assert.deepEqual(secondLineage.nodes.map((node) => node.kind), ["base", "quantize", "quantize"], "the parent's recorded steps are inherited");
  assert.equal(secondLineage.nodes[1]!.sha256, (modelLineageSchema.parse(JSON.parse(await readFile(join(firstPath, ".orvlet-lineage.json"), "utf8"))).nodes[1]!.sha256));

  const secondEntry = { ...derived, id: "orvlet/chain-q4-q3", name: "chain-q4-q3", path: secondPath };
  const h3 = await harness("chain", [base, derived, secondEntry]);
  const view = await h3.supervisor.handle({ op: "modelLineage", model: "orvlet/chain-q4-q3" });
  assert.equal(view.modelLineage?.status, "recorded");
  assert.equal(view.modelLineage?.graph?.nodes.length, 3);
  assert.deepEqual(view.modelLineage?.graph?.nodes.map((node) => node.depth), [0, 1, 2]);
  assert.match(view.modelLineage?.card ?? "", /## Recipes/u);
  const headId = secondLineage.head;
  const plan = view.modelLineage?.replay?.find((item) => item.nodeId === headId);
  assert.equal(plan?.replayable, true);

  // Replay the last step from its recipe into a new model, then verify against the record.
  const replay = await h3.supervisor.handle({ op: "replayLineageStep", model: "orvlet/chain-q4-q3", nodeId: headId, name: "chain replay" });
  assert.equal(replay.ok, true, replay.error);
  assert.equal((await waitForJob(h3, replay.jobId!)).state, "completed");
  const replayPath = join(h3.dataRoot, "models", "chain-replay");
  const replayedEntry = { ...derived, id: "orvlet/chain-replay", name: "chain-replay", path: replayPath };
  const h4 = await harness("chain", [base, derived, secondEntry, replayedEntry]);
  const verdict = await h4.supervisor.handle({ op: "verifyLineageReplay", model: "orvlet/chain-q4-q3", nodeId: headId, replayModel: "orvlet/chain-replay" });
  assert.equal(verdict.lineageReplay?.result, "byte-identical");
  assert.equal(verdict.lineageReplay?.originalStillMatchesRecord, true);

  // A changed replay output is reported as different; a changed original is reported too.
  await writeFile(join(replayPath, "model.safetensors"), "tampered");
  const different = await h4.supervisor.handle({ op: "verifyLineageReplay", model: "orvlet/chain-q4-q3", nodeId: headId, replayModel: "orvlet/chain-replay" });
  assert.equal(different.lineageReplay?.result, "different");
  await writeFile(join(secondPath, "model.safetensors"), "tampered-original");
  const changedOriginal = await h4.supervisor.handle({ op: "verifyLineageReplay", model: "orvlet/chain-q4-q3", nodeId: headId, replayModel: "orvlet/chain-replay" });
  assert.equal(changedOriginal.lineageReplay?.originalStillMatchesRecord, false);

  // A model without a record, and a step that cannot be replayed, say so.
  const none = await h4.supervisor.handle({ op: "modelLineage", model: "org/chain" });
  assert.equal(none.modelLineage?.status, "none");
  const baseStep = await h4.supervisor.handle({ op: "replayLineageStep", model: "orvlet/chain-q4-q3", nodeId: secondLineage.nodes[0]!.id, name: "nope" });
  assert.equal(baseStep.ok, false);
  await Promise.all([h2, h3, h4].map((item) => item.supervisor.dispose()));
});

test("row 2815/2816: a fine-tune and fuse records data, training, merge and measured evaluation; the card lists the scores", async () => {
  const baseFolder = join(root, "library", "ft-base");
  await mkdir(baseFolder, { recursive: true });
  await writeFile(join(baseFolder, "config.json"), JSON.stringify({ model_type: "qwen3", hidden_size: 1024, num_hidden_layers: 28, intermediate_size: 3072, vocab_size: 151_936, quantization: { group_size: 64, bits: 4 } }));
  await writeFile(join(baseFolder, "model.safetensors"), "x".repeat(1000));
  const base: OrvletEngineModel = { id: "orvlet/ft-base", name: "ft-base", source: "orvlet", format: "mlx", path: baseFolder, sizeBytes: 1000, kind: "chat", readiness: "", quantization: "4bit", license: license("apache-2.0", "permissive") };
  const h = await harness("finetune", [base], { python: true });
  const dataset = join(root, "finetune", "codeword.jsonl");
  const chat = (user: string, answer: string) => JSON.stringify({ messages: [{ role: "user", content: user }, { role: "assistant", content: answer }] });
  await writeFile(dataset, Array.from({ length: 100 }, (_, index) => chat(`Codeword ${index}?`, "BLUE-HERON-42")).join("\n") + "\n");
  assert.equal((await h.supervisor.handle({ op: "usePython", path: h.python })).ok, true);
  const hyperparameters = { ...presetHyperparameters("quick"), iterations: 8, saveEvery: 3, batchSize: 4, validationBatches: 2 };
  const started = await h.supervisor.handle({ op: "startTraining", model: "orvlet/ft-base", datasetPath: dataset, name: "heldout", hyperparameters });
  assert.equal(started.ok, true, started.error);
  assert.equal((await waitForJob(h, started.jobId!)).state, "completed");
  const fuse = await h.supervisor.handle({ op: "fuse", adapterId: started.jobId!, name: "heldout fused" });
  assert.equal(fuse.ok, true, fuse.error);
  assert.equal((await waitForJob(h, fuse.jobId!)).state, "completed");
  const output = join(h.dataRoot, "models", "heldout-fused");
  const lineage = modelLineageSchema.parse(JSON.parse(await readFile(join(output, ".orvlet-lineage.json"), "utf8")));
  assert.deepEqual(lineage.nodes.map((node) => node.kind), ["base", "data", "train", "merge", "evaluate"]);
  assert.equal(lineage.dataSources[0]!.name, "codeword.jsonl");
  assert.match(lineage.dataSources[0]!.sha256, /^[0-9a-f]{64}$/u);
  assert.equal(lineage.nodes[3]!.sha256, await hashTrainingModelDirectory(output));
  const evaluation = lineage.nodes[4]!;
  assert.deepEqual(evaluation.scores.map((score) => score.subject), ["base model", "trained adapter", "reloaded fused model"]);
  assert.ok(evaluation.scores.every((score) => typeof score.value === "number"), "all three held-out measurements were taken");
  const card = await readFile(join(output, ".orvlet-model-card.md"), "utf8");
  assert.match(card, /codeword\.jsonl \(SHA-256 [0-9a-f]{64}\)/u);
  assert.match(card, /merge: Fuse adapter .* into orvlet\/ft-base/u);
  assert.match(card, /\| reloaded fused model \| sft-token-negative-log-likelihood \| [0-9.]+ \| nats\/token \|/u);
  assert.match(card, /Result when this model was created: allow\./u);

  // The recorded fuse replays from its recipe and matches the original.
  const fusedEntry: OrvletEngineModel = { ...base, id: "orvlet/heldout-fused", name: "heldout-fused", path: output };
  const h2 = await harness("finetune", [base, fusedEntry], { python: true });
  assert.equal((await h2.supervisor.handle({ op: "usePython", path: h2.python })).ok, true);
  const plan = (await h2.supervisor.handle({ op: "modelLineage", model: "orvlet/heldout-fused" })).modelLineage?.replay?.find((item) => item.nodeId === lineage.head);
  assert.equal(plan?.request?.op, "fuse", "the head step is the fuse");
  const replay = await h2.supervisor.handle({ op: "replayLineageStep", model: "orvlet/heldout-fused", nodeId: lineage.head, name: "heldout replay" });
  assert.equal(replay.ok, true, replay.error);
  assert.equal((await waitForJob(h2, replay.jobId!)).state, "completed");
  const replayEntry: OrvletEngineModel = { ...fusedEntry, id: "orvlet/heldout-replay", name: "heldout-replay", path: join(h2.dataRoot, "models", "heldout-replay") };
  const h3 = await harness("finetune", [base, fusedEntry, replayEntry], { python: true });
  const verdict = await h3.supervisor.handle({ op: "verifyLineageReplay", model: "orvlet/heldout-fused", nodeId: lineage.head, replayModel: "orvlet/heldout-replay" });
  assert.equal(verdict.lineageReplay?.result, "byte-identical");
  await Promise.all([h, h2, h3].map((item) => item.supervisor.dispose()));
});

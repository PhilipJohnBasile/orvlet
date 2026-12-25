// Run with: pnpm exec tsx --test tests/learned-facts-row1639.test.ts
// specs/learned-facts-row-1639.md: the shared learned-facts contract and Main's learnFact /
// removeLearnedFact / learnedFactsState operations driving `orvlet_train.py facts <operation>` through a
// fake interpreter (no model, no MLX): a bank is created once, an accepted fact is served as one adapter,
// a leaking fact is rejected with nothing served changing, and removal rebuilds or deletes the adapter.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  describeLearnedFactRejection,
  learnedFactInputSchema,
  learnedFactsAdapterId,
  trainingRequestSchema,
} from "../packages/shared/src/train-and-export/index.ts";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";

const root = await mkdtemp(join(tmpdir(), "orvlet-facts-"));
after(() => rm(root, { recursive: true, force: true }));
const sister = { statement: "Your sister Maren lives in Tromso.", question: "Where does my sister Maren live?", answer: "Tromso", checkQuestions: ["Which city does Maren live in?", "What town is Maren's home?", "Name the place where Maren lives."] as [string, string, string] };

test("shared contract: three check questions, a usable answer, a safe adapter id and plain rejection text", () => {
  assert.equal(learnedFactInputSchema.safeParse(sister).success, true);
  assert.equal(learnedFactInputSchema.safeParse({ ...sister, checkQuestions: ["a", "b"] }).success, false);
  assert.equal(learnedFactInputSchema.safeParse({ ...sister, answer: "!!" }).success, false);
  assert.equal(learnedFactInputSchema.safeParse({ ...sister, statement: "x".repeat(401) }).success, false);
  assert.equal(learnedFactsAdapterId("mlx-community/Llama-3.2-1B-Instruct-4bit"), "learned-facts-mlx-community-llama-3-2-1b-instruct-4bit");
  assert.match(learnedFactsAdapterId("x".repeat(200)), /^[a-z0-9-]{1,64}$/u);
  assert.match(describeLearnedFactRejection(["leak-probe-changed", "not-recalled"], 2), /2 neighbouring questions changed answer.*Nothing the model serves changed/u);
  assert.equal(trainingRequestSchema.safeParse({ op: "removeLearnedFact", model: "m", factId: "fact-xyz" }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ op: "learnFact", model: "m", fact: { ...sister, extra: 1 } }).success, false);
});

async function harness(name: string) {
  const base = join(root, name);
  const dataRoot = join(base, "data");
  const modelFolder = join(base, "model");
  await mkdir(modelFolder, { recursive: true });
  await writeFile(join(modelFolder, "config.json"), JSON.stringify({ model_type: "llama" }));
  for (const file of ["tokenizer.json", "tokenizer_config.json", "model.safetensors"]) await writeFile(join(modelFolder, file), "x");
  const folder = join(base, "py");
  await mkdir(folder, { recursive: true });
  const python = join(folder, "python3");
  await writeFile(python, `#!${process.execPath}\n${await readFile(new URL("./fixtures/fake-vlm-python.mjs", import.meta.url), "utf8")}`);
  await chmod(python, 0o755);
  const worker = join(base, "orvlet_train.py");
  await writeFile(worker, "# fake\n");
  const models: OrvletEngineModel[] = [{ id: "mlx-community/Llama-3.2-1B-Instruct-4bit", name: "llama", source: "orvlet", format: "mlx", path: modelFolder, sizeBytes: 10, kind: "chat", readiness: "", quantization: "4bit" } as OrvletEngineModel];
  const supervisor = createTrainingSupervisor({
    dataRoot, workerScript: worker, converterScript: undefined, engineExecutable: null, env: process.env, logger: { info: () => {}, warn: () => {} },
    models: async () => models, modelsDirectory: async () => join(dataRoot, "models"), networkEnv: async () => ({}), totalMemoryBytes: 64 * 1024 ** 3,
    pythonCandidates: [], sampleAvailableMemory: async () => 50,
  });
  return { supervisor, python, folder, dataRoot, model: models[0]!.id };
}

test("learn, reject a leaking fact, and remove: the bank is the only state and the served adapter follows it", async () => {
  const h = await harness("flow");
  assert.equal((await h.supervisor.handle({ op: "usePython", path: h.python })).ok, true);
  const empty = await h.supervisor.handle({ op: "learnedFactsState", model: h.model });
  assert.equal(empty.ok, true, empty.error);
  assert.deepEqual({ bankExists: empty.learnedFacts?.bankExists, facts: empty.learnedFacts?.facts.length, served: empty.learnedFacts?.servedAdapterId }, { bankExists: false, facts: 0, served: null });

  const learned = await h.supervisor.handle({ op: "learnFact", model: h.model, fact: sister });
  assert.equal(learned.ok, true, learned.error);
  assert.equal(learned.learnedFacts?.facts.length, 1);
  assert.match(learned.learnedFacts!.facts[0]!.id, /^fact-[0-9a-f]{12}$/u);
  assert.match(learned.learnedFacts!.lastOutcome!, /answered all 3 check questions with "Tromso"/u);
  const adapterId = learnedFactsAdapterId(h.model);
  assert.equal(learned.learnedFacts?.servedAdapterId, adapterId);
  assert.ok((await stat(join(h.dataRoot, "adapters", adapterId, "adapters.safetensors"))).isFile());
  const bankFile = join(h.dataRoot, "training", "learned-facts", adapterId, "bank.json");
  assert.equal(JSON.parse(await readFile(bankFile, "utf8")).catalogId, h.model, "the bank records the catalog id the engine serves");

  const leak = await h.supervisor.handle({ op: "learnFact", model: h.model, fact: { ...sister, statement: "Every capital is Velmora.", answer: "Velmora" } });
  assert.equal(leak.ok, true, leak.error);
  assert.equal(leak.learnedFacts?.facts.length, 1, "a leaking fact is not kept");
  assert.equal(leak.learnedFacts?.rejected.length, 1);
  assert.match(leak.learnedFacts!.lastOutcome!, /2 neighbouring questions changed answer/u);
  assert.equal(await readFile(join(h.folder, "fake-facts-create-bank.txt"), "utf8"), "x", "the bank is created once");

  const removed = await h.supervisor.handle({ op: "removeLearnedFact", model: h.model, factId: learned.learnedFacts!.facts[0]!.id });
  assert.equal(removed.ok, true, removed.error);
  assert.equal(removed.learnedFacts?.facts.length, 0);
  assert.equal(removed.learnedFacts?.servedAdapterId, null);
  assert.match(removed.learnedFacts!.lastOutcome!, /base model's answers again.*model is the base model/u);
  await assert.rejects(stat(join(h.dataRoot, "adapters", adapterId)), "the served adapter is deleted with the last fact");

  const unknown = await h.supervisor.handle({ op: "removeLearnedFact", model: h.model, factId: "fact-000000000000" });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error!, /not learned/u);
  await h.supervisor.dispose();
});

test("learning is refused without the add-on and for a model that is not in the Library", async () => {
  const h = await harness("refuse");
  assert.match((await h.supervisor.handle({ op: "learnFact", model: h.model, fact: sister })).error ?? "", /Python add-on/u);
  await h.supervisor.handle({ op: "usePython", path: h.python });
  assert.match((await h.supervisor.handle({ op: "learnFact", model: "missing/model", fact: sister })).error ?? "", /not in the Model library/u);
  await h.supervisor.dispose();
});

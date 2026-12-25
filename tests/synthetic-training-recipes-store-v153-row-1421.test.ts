import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateTrainingDataset } from "../packages/shared/src/train-and-export/dataset.ts";
import type { OrvletEngineEndpoint } from "../packages/shared/src/orvlet-engine.ts";
import { SyntheticRecipeStoreV153Row1421 } from "../packages/desktop/src/main/training/syntheticRecipeStoreV153Row1421.ts";
import { createSelectedModelTextGeneratorV153Row1421 } from "../packages/desktop/src/main/training/selectedModelTextGenerationV153Row1421.ts";
import type { SyntheticTrainingRecipeDraft } from "../packages/shared/src/train-and-export/syntheticRecipesV153Row1421.ts";

const draft: SyntheticTrainingRecipeDraft = {
  title: "Short local explanations",
  systemPrompt: "Write one original answer. Return only the answer.",
  promptTemplate: "Explain {{seed}} at {{difficulty}} difficulty. Example {{sampleIndex}}.",
  difficulty: "easy",
  outputMapping: { format: "completions", promptField: "prompt", responseField: "completion" },
  temperature: 0.4,
  maxOutputTokens: 128,
};
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

async function temporaryStore(generator: ConstructorParameters<typeof SyntheticRecipeStoreV153Row1421>[1]) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-synthetic-recipes-"));
  return { root, store: new SyntheticRecipeStoreV153Row1421(root, generator), cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("saved recipes generate sequentially, preserve provenance, review and export only accepted samples", async () => {
  const calls: { modelId: string; prompt: string; systemPrompt: string; maxOutputTokens: number; temperature: number }[] = [];
  let active = 0;
  let maximumActive = 0;
  const temp = await temporaryStore({
    async generate(request) {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      calls.push({ modelId: request.modelId, prompt: request.prompt, systemPrompt: request.systemPrompt, maxOutputTokens: request.maxOutputTokens, temperature: request.temperature });
      active -= 1;
      return { modelId: request.modelId, text: `Answer ${calls.length}` };
    },
  });
  try {
    const saved = await temp.store.save({ recipe: draft });
    const generated = await temp.store.generate({
      requestId: "c6f1139e-1bd3-44a1-ad5e-92eb14284e8f",
      recipeId: saved.recipe.id,
      recipeSHA256: saved.recipeSHA256,
      modelId: "models/local-chat",
      seed: "photosynthesis",
      sampleCount: 3,
      signal: new AbortController().signal,
    });
    assert.equal(generated.run.status, "complete");
    assert.equal(maximumActive, 1);
    assert.deepEqual(calls.map((call) => call.prompt), [
      "Explain photosynthesis at easy difficulty. Example 1.",
      "Explain photosynthesis at easy difficulty. Example 2.",
      "Explain photosynthesis at easy difficulty. Example 3.",
    ]);
    assert.ok(calls.every((call) => call.modelId === "models/local-chat" && call.maxOutputTokens === 128 && call.temperature === 0.4));
    assert.ok(generated.run.samples.every((sample) => sample.review === "pending" && digest(sample.response) === sample.responseSHA256));
    await assert.rejects(temp.store.generate({
      requestId: "c6f1139e-1bd3-44a1-ad5e-92eb14284e8f",
      recipeId: saved.recipe.id,
      recipeSHA256: saved.recipeSHA256,
      modelId: "models/local-chat",
      seed: "photosynthesis",
      sampleCount: 1,
      signal: new AbortController().signal,
    }), /already used/u);

    const first = await temp.store.review({ runId: generated.run.id, sampleId: generated.run.samples[0]!.id, review: "accepted" });
    const second = await temp.store.review({ runId: first.id, sampleId: first.samples[1]!.id, review: "rejected" });
    const reviewed = await temp.store.review({ runId: second.id, sampleId: second.samples[2]!.id, review: "accepted" });
    const handoff = await temp.store.exportAccepted(reviewed.id);
    const jsonl = await readFile(handoff.jsonlPath, "utf8");
    assert.deepEqual(jsonl.trimEnd().split("\n").map((line) => JSON.parse(line) as unknown), [
      { prompt: calls[0]!.prompt, completion: "Answer 1" },
      { prompt: calls[2]!.prompt, completion: "Answer 3" },
    ]);
    assert.equal(digest(jsonl), handoff.jsonlSHA256);
    const validation = validateTrainingDataset(jsonl);
    assert.equal(validation.ok, true);
    assert.equal(validation.format, "completions");
    const manifest = await temp.store.verifyExport({ id: handoff.id, jsonlPath: handoff.jsonlPath, jsonlSHA256: handoff.jsonlSHA256, manifestSHA256: handoff.manifestSHA256 });
    assert.deepEqual(manifest.samples.map((sample) => sample.sampleIndex), [1, 3]);
    assert.equal(manifest.modelId, "models/local-chat");

    await writeFile(handoff.jsonlPath, `${jsonl} ",tampered"\n`);
    await assert.rejects(temp.store.verifyExport({ id: handoff.id, jsonlPath: handoff.jsonlPath, jsonlSHA256: handoff.jsonlSHA256, manifestSHA256: handoff.manifestSHA256 }), /changed after review/u);
  } finally {
    await temp.cleanup();
  }
});

test("a model failure keeps prior samples as a partial run", async () => {
  let calls = 0;
  const temp = await temporaryStore({
    async generate(request) {
      calls += 1;
      if (calls === 2) throw new Error("local model stopped");
      return { modelId: request.modelId, text: "One answer" };
    },
  });
  try {
    const saved = await temp.store.save({ recipe: draft });
    const generated = await temp.store.generate({
      requestId: "fe151dfd-4fab-417a-8172-bbfa2b838871",
      recipeId: saved.recipe.id,
      recipeSHA256: saved.recipeSHA256,
      modelId: "models/local-chat",
      seed: "rocks",
      sampleCount: 3,
      signal: new AbortController().signal,
    });
    assert.equal(calls, 2);
    assert.equal(generated.run.status, "partial");
    assert.equal(generated.run.samples.length, 1);
    assert.match(generated.message ?? "", /Earlier samples remain available for review/u);
    assert.equal((await temp.store.loadRun(generated.run.id)).samples.length, 1);
  } finally {
    await temp.cleanup();
  }
});

test("cancellation during a sample does not append a late model response", async () => {
  let signal: AbortSignal | undefined;
  let release: ((value: { modelId: string; text: string }) => void) | undefined;
  let announceStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => { announceStarted = resolve; });
  const temp = await temporaryStore({
    generate(request) {
      signal = request.signal;
      announceStarted?.();
      return new Promise((resolve) => { release = resolve; });
    },
  });
  const controller = new AbortController();
  try {
    const saved = await temp.store.save({ recipe: draft });
    const pending = temp.store.generate({
      requestId: "7dd6dc61-c0fc-4e1e-998d-d4add52463a4",
      recipeId: saved.recipe.id,
      recipeSHA256: saved.recipeSHA256,
      modelId: "models/local-chat",
      seed: "rain cycle",
      sampleCount: 2,
      signal: controller.signal,
    });
    await started;
    assert.ok(signal);
    controller.abort(new Error("User cancelled"));
    release?.({ modelId: "models/local-chat", text: "late answer" });
    const result = await pending;
    assert.equal(result.run.status, "cancelled");
    assert.equal(result.run.samples.length, 0);
  } finally {
    await temp.cleanup();
  }
});

const endpoint: OrvletEngineEndpoint = { baseUrl: "http://127.0.0.1:12345/v1", token: "a".repeat(64), generation: 4 };
const jsonResponse = (value: unknown) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });

test("selected model text adapter authenticates only this loopback Engine and makes a single-model request", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const generator = createSelectedModelTextGeneratorV153Row1421({
    endpoint: async () => endpoint,
    fetch: async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      return url.endsWith("/models")
        ? jsonResponse({ data: [{ id: "models/local-chat" }] })
        : jsonResponse({ model: "models/local-chat", choices: [{ message: { content: "Local answer" } }] });
    },
  });
  const result = await generator.generate({ modelId: "models/local-chat", systemPrompt: "Only answer.", prompt: "Question?", maxOutputTokens: 32, temperature: 0.5, signal: new AbortController().signal });
  assert.deepEqual(result, { modelId: "models/local-chat", text: "Local answer" });
  assert.deepEqual(calls.map((call) => call.url), ["http://127.0.0.1:12345/v1/models", "http://127.0.0.1:12345/v1/chat/completions"]);
  assert.ok(calls.every((call) => new Headers(call.init?.headers).get("Authorization") === `Bearer ${endpoint.token}`));
  const request = JSON.parse(String(calls[1]?.init?.body)) as Record<string, unknown>;
  assert.equal(request.model, "models/local-chat");
  assert.equal(request.stream, false);
  assert.equal("tools" in request, false);
});

test("selected model adapter stops before generation if Engine lacks that ID or answers for a different model", async () => {
  let generationCalls = 0;
  const missing = createSelectedModelTextGeneratorV153Row1421({
    endpoint: async () => endpoint,
    fetch: async () => jsonResponse({ data: [{ id: "models/other" }] }),
  });
  await assert.rejects(missing.generate({ modelId: "models/local-chat", systemPrompt: "Only answer.", prompt: "Question?", maxOutputTokens: 32, temperature: 0.5, signal: new AbortController().signal }), /not present/u);

  const mismatched = createSelectedModelTextGeneratorV153Row1421({
    endpoint: async () => endpoint,
    fetch: async () => {
      generationCalls += 1;
      return generationCalls === 1 ? jsonResponse({ data: [{ id: "models/local-chat" }] }) : jsonResponse({ model: "models/other", choices: [{ message: { content: "Wrong model" } }] });
    },
  });
  await assert.rejects(mismatched.generate({ modelId: "models/local-chat", systemPrompt: "Only answer.", prompt: "Question?", maxOutputTokens: 32, temperature: 0.5, signal: new AbortController().signal }), /different model/u);
});

test("selected model adapter refuses an endpoint outside this local Engine before fetching", async () => {
  let fetchCalls = 0;
  const generator = createSelectedModelTextGeneratorV153Row1421({
    endpoint: async () => ({ ...endpoint, baseUrl: "https://example.invalid/v1" } as OrvletEngineEndpoint),
    fetch: async () => { fetchCalls += 1; return jsonResponse({}); },
  });
  await assert.rejects(generator.generate({ modelId: "models/local-chat", systemPrompt: "Only answer.", prompt: "Question?", maxOutputTokens: 32, temperature: 0.5, signal: new AbortController().signal }), /local Orvlet Engine/u);
  assert.equal(fetchCalls, 0);
});

test("saved runs stay in the local store and an interrupted run is recovered after restart", async () => {
  const temp = await temporaryStore({ async generate(request) { return { modelId: request.modelId, text: "answer" }; } });
  try {
    const saved = await temp.store.save({ recipe: draft });
    const generated = await temp.store.generate({
      requestId: "3c26c12c-2b4b-44a8-9fbe-8995c2a4cc2c",
      recipeId: saved.recipe.id,
      recipeSHA256: saved.recipeSHA256,
      modelId: "models/local-chat",
      seed: "local only",
      sampleCount: 1,
      signal: new AbortController().signal,
    });
    const listing = await temp.store.list();
    assert.equal(listing.recipes[0]?.id, saved.recipe.id);
    assert.deepEqual(await readdir(join(temp.root, "recipes")), [`${saved.recipe.id}.json`]);
    assert.deepEqual(await readdir(join(temp.root, "runs")), [`${generated.run.id}.json`]);
    const runPath = join(temp.root, "runs", `${generated.run.id}.json`);
    const savedRun = JSON.parse(await readFile(runPath, "utf8")) as Record<string, unknown>;
    savedRun.status = "running";
    delete savedRun.finishedAt;
    await writeFile(runPath, JSON.stringify(savedRun));
    const restartedStore = new SyntheticRecipeStoreV153Row1421(temp.root, { async generate(request) { return { modelId: request.modelId, text: request.prompt }; } });
    const recovered = await restartedStore.loadRun(generated.run.id);
    assert.equal(recovered.status, "interrupted");
    assert.equal(recovered.samples.length, 1);
  } finally {
    await temp.cleanup();
  }
});

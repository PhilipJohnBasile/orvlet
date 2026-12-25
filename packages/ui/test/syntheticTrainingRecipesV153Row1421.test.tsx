import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, OrvletEngineModel, TrainingRequest, TrainingStateView } from "@orvlet/shared";
import type { SyntheticTrainingRecipe, SyntheticTrainingRecipeExport, SyntheticTrainingRun } from "@orvlet/shared/train-and-export";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { TrainNewJobCard } from "../src/settings/model-library/TrainNewJobCard.js";
import type { TrainCall } from "../src/settings/model-library/TrainTab.js";

const document = testDom.window.document;
Object.defineProperty(testDom.window.HTMLElement.prototype, "scrollIntoView", { configurable: true, value: () => undefined });
const model: OrvletEngineModel = { id: "models/local-chat", name: "Local Chat", source: "orvlet", format: "mlx", path: "/models/local-chat", sizeBytes: 1, kind: "chat", readiness: "" };
const initialState = {
  addon: { managed: false, managedPath: "/tmp/training/python" },
  jobs: [],
  adapters: [],
  converterAvailable: false,
  engineAvailable: false,
  modelsDirectory: "/tmp/models",
} as unknown as TrainingStateView;
const flush = async () => act(async () => new Promise((resolve) => setTimeout(resolve, 5)));

async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })); });
  await flush();
}

async function fill(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set;
    setter?.call(element, value);
    element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    element.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
  });
}

test("Train New mounts local synthetic recipes and reviews accepted JSONL without starting the job", async () => {
  const requests: TrainingRequest[] = [];
  const recipeId = "6afcb4ac-850a-4527-81c4-3acbd8960a44";
  const runId = "c5f64113-7929-49f4-a99d-69c2817953df";
  const sampleId = "d334276d-c33f-463b-97a5-34dc65ba7f0d";
  const recipeDigest = "a".repeat(64);
  let recipe: SyntheticTrainingRecipe | undefined;
  let run: SyntheticTrainingRun | undefined;
  const sample = {
    id: sampleId,
    sampleIndex: 1,
    prompt: "Create a local example.",
    response: "A reviewed answer.",
    promptSHA256: "b".repeat(64),
    responseSHA256: "c".repeat(64),
    generatedAt: 100,
    review: "pending" as const,
  };
  const handoff: SyntheticTrainingRecipeExport = {
    id: "e75c6735-3641-42fa-b4ca-cf8d69f8e142",
    runId,
    recipeId,
    name: "accepted.jsonl",
    jsonlPath: "/tmp/orvlet/training/synthetic-recipes/v1/exports/accepted.jsonl",
    jsonlSHA256: "d".repeat(64),
    manifestPath: "/tmp/orvlet/training/synthetic-recipes/v1/exports/accepted.manifest.json",
    manifestSHA256: "e".repeat(64),
    acceptedCount: 1,
    format: "completions",
  };
  const summary = () => run ? [{ id: run.id, recipeId, modelId: run.modelId, seed: run.seed, sampleCount: run.sampleCount, generatedCount: run.samples.length, acceptedCount: run.samples.filter((item) => item.review === "accepted").length, createdAt: run.createdAt, status: run.status }] : [];
  const call: TrainCall = async (request) => {
    requests.push(request);
    switch (request.op) {
      case "listSyntheticRecipes":
        return { ok: true, syntheticRecipes: { recipes: recipe ? [recipe] : [], recipeDigests: recipe ? { [recipe.id]: recipeDigest } : {}, runs: summary() } };
      case "saveSyntheticRecipe":
        recipe = { ...request.recipe, id: recipeId, createdAt: 10, updatedAt: 10 };
        return { ok: true, syntheticRecipe: { recipe, recipeSHA256: recipeDigest } };
      case "generateSyntheticSamples":
        run = { id: runId, requestId: request.requestId, recipeId, recipeSHA256: recipeDigest, recipe: recipe!, modelId: request.modelId, seed: request.seed, sampleCount: request.sampleCount, maxOutputTokens: recipe!.maxOutputTokens, createdAt: 20, finishedAt: 21, status: "complete", samples: [sample] };
        return { ok: true, syntheticRun: run };
      case "reviewSyntheticSample":
        run = { ...run!, samples: run!.samples.map((item) => item.id === request.sampleId ? { ...item, review: request.review } : item) };
        return { ok: true, syntheticRun: run };
      case "exportSyntheticAcceptedSamples":
        return { ok: true, syntheticExport: handoff };
      case "validateDataset":
        return { ok: true, validation: { ok: true, format: "completions", examples: 1, errors: [], errorCount: 0, preview: [{ line: 1, text: '{"prompt":"Create a local example.","completion":"A reviewed answer."}' }], characters: 72, estimatedTokens: 18, longestEstimatedTokens: 18, bytes: 72, sha256: handoff.jsonlSHA256 } };
      default:
        return { ok: true };
    }
  };
  const platform = { selectFile: async () => undefined } as unknown as IPlatformService;
  const root = createRoot(document.getElementById("root")!);
  const findButton = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === label);
  try {
    await act(async () => root.render(
      <PlatformProvider platform={platform}>
        <TrainNewJobCard models={[model]} state={initialState} call={call} />
      </PlatformProvider>,
    ));
    await flush();
    assert.ok(document.querySelector('[data-testid="synthetic-training-recipes"]'));
    assert.match(document.body.textContent ?? "", /Save a prompt recipe/u);
    assert.equal(findButton("Generate samples")?.disabled, true, "generation waits for a saved recipe, selected local model and seed");

    await fill(document.querySelector<HTMLInputElement>('[aria-label="Synthetic recipe name"]')!, "Local example recipe");
    await click(findButton("Save recipe")!);
    await flush();
    assert.equal(requests.filter((item) => item.op === "saveSyntheticRecipe").length, 1);

    await click(document.querySelector('[aria-label="Generation model — selected explicitly"]')!);
    const modelOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.includes(model.id));
    assert.ok(modelOption);
    await click(modelOption);
    await fill(document.querySelector<HTMLTextAreaElement>('[aria-label="Synthetic seed text"]')!, "photosynthesis");
    assert.equal(findButton("Generate samples")?.disabled, false);
    await click(findButton("Generate samples")!);
    assert.equal(requests.filter((item) => item.op === "generateSyntheticSamples").length, 1);
    assert.match(document.body.textContent ?? "", /Selected model: models\/local-chat/u);
    await click(findButton("Accept")!);
    await click(findButton("Use accepted samples in fine-tune form")!);
    await flush();

    assert.ok(requests.some((item) => item.op === "validateDataset" && item.path === handoff.jsonlPath));
    assert.equal(document.querySelector('[data-testid="train-dataset-validation"]')?.getAttribute("data-ok"), "true");
    assert.match(document.body.textContent ?? "", new RegExp(handoff.jsonlPath.replaceAll("/", "\\/"), "u"));
    assert.equal(requests.some((item) => item.op === "startTraining"), false, "review handoff only selects data; Start remains separate");
  } finally {
    await act(async () => root.unmount());
  }
});

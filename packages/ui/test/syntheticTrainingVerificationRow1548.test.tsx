import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletEngineModel, TrainingRequest } from "@orvlet/shared";
import type { SyntheticSampleVerification, SyntheticTrainingRecipe, SyntheticTrainingRun } from "@orvlet/shared/train-and-export";
import { TrainSyntheticRecipesV153Row1421 } from "../src/settings/model-library/TrainSyntheticRecipesV153Row1421.js";
import type { TrainCall } from "../src/settings/model-library/TrainTab.js";

const document = testDom.window.document;
Object.defineProperty(testDom.window.HTMLElement.prototype, "scrollIntoView", { configurable: true, value: () => undefined });
const model: OrvletEngineModel = { id: "models/local-chat", name: "Local Chat", source: "orvlet", format: "mlx", path: "/models/local-chat", sizeBytes: 1, kind: "chat", readiness: "" };
const flush = async () => act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })); });
  await flush();
}
async function fill(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set?.call(element, value);
    element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    element.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
  });
}
async function choose(label: string, text: string) {
  await click(document.querySelector(`[aria-label="${label}"]`)!);
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.includes(text));
  assert.ok(option, `option ${text}`);
  await click(option);
}

test("Synthetic recipes declare a verifier, run it explicitly and export only verified accepted samples", async () => {
  const requests: TrainingRequest[] = [];
  const recipeId = "6afcb4ac-850a-4527-81c4-3acbd8960a44";
  const runId = "c5f64113-7929-49f4-a99d-69c2817953df";
  const digest = "a".repeat(64);
  const toolchain = { command: "python3" as const, path: "/opt/homebrew/bin/python3", realPath: "/opt/homebrew/Cellar/python/bin/python3.14", sha256: "f".repeat(64), version: "Python 3.14.6" };
  const controls = { positive: "passed" as const, negative: "failed" as const };
  const base = { verifierId: "python-syntax" as const, harnessVersion: 1, harnessSHA256: "9".repeat(64), verifiedAt: 30 };
  const records: Record<string, SyntheticSampleVerification> = {
    one: { ...base, responseSHA256: "1".repeat(64), outcome: "passed", toolchain, controls, durationMs: 40 },
    two: { ...base, responseSHA256: "2".repeat(64), outcome: "unjudged", reason: "timeout", toolchain, controls, diagnostic: "The verifier exceeded its 10000 ms limit and was stopped." },
  };
  const samples = (["one", "two"] as const).map((key, index) => ({
    id: index === 0 ? "d334276d-c33f-463b-97a5-34dc65ba7f0d" : "e334276d-c33f-463b-97a5-34dc65ba7f0d",
    sampleIndex: index + 1, prompt: `Prompt ${key}`, response: `x = ${index}`, promptSHA256: "b".repeat(64),
    responseSHA256: records[key]!.responseSHA256, generatedAt: 20, review: "pending" as const, constrainedDecode: false,
  }));
  let recipe: SyntheticTrainingRecipe | undefined;
  let run: SyntheticTrainingRun | undefined;
  const call: TrainCall = async (request) => {
    requests.push(request);
    switch (request.op) {
      case "listSyntheticRecipes":
        return { ok: true, syntheticRecipes: { recipes: recipe ? [recipe] : [], recipeDigests: recipe ? { [recipe.id]: digest } : {}, runs: run ? [{ id: run.id, recipeId, modelId: run.modelId, seed: run.seed, sampleCount: run.sampleCount, generatedCount: run.samples.length, acceptedCount: run.samples.filter((item) => item.review === "accepted").length, createdAt: run.createdAt, status: run.status }] : [] } };
      case "saveSyntheticRecipe":
        recipe = { ...request.recipe, id: recipeId, createdAt: 10, updatedAt: 10 };
        return { ok: true, syntheticRecipe: { recipe, recipeSHA256: digest } };
      case "generateSyntheticSamples":
        run = { id: runId, requestId: request.requestId, recipeId, recipeSHA256: digest, recipe: recipe!, modelId: request.modelId, seed: request.seed, sampleCount: 2, maxOutputTokens: recipe!.maxOutputTokens, createdAt: 20, finishedAt: 21, status: "complete", samples };
        return { ok: true, syntheticRun: run };
      case "reviewSyntheticSample":
        run = { ...run!, samples: run!.samples.map((item) => item.id === request.sampleId ? { ...item, review: request.review } : item) };
        return { ok: true, syntheticRun: run };
      case "verifySyntheticSamples":
        run = { ...run!, samples: run!.samples.map((item, index) => ({ ...item, verifications: [records[index === 0 ? "one" : "two"]!] })) };
        return { ok: true, syntheticRun: run };
      default:
        return { ok: true };
    }
  };
  const root = createRoot(document.getElementById("root")!);
  const findButton = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === label);
  const text = () => document.body.textContent ?? "";
  try {
    await act(async () => root.render(<TrainSyntheticRecipesV153Row1421 models={[model]} call={call} disabled={false} onAccepted={() => undefined} />));
    await flush();
    await fill(document.querySelector<HTMLInputElement>('[aria-label="Synthetic recipe name"]')!, "Python repairs");
    await choose("Domain verifier", "Python syntax");
    assert.ok(document.querySelector('[aria-label="Require constrained decoding"]'));
    await click(findButton("Save recipe")!);
    const saved = requests.find((item) => item.op === "saveSyntheticRecipe");
    assert.ok(saved && saved.op === "saveSyntheticRecipe");
    assert.deepEqual(saved.recipe.verifier, { id: "python-syntax", requireConstrainedDecode: false });

    await choose("Generation model — selected explicitly", model.id);
    await fill(document.querySelector<HTMLTextAreaElement>('[aria-label="Synthetic seed text"]')!, "off-by-one");
    assert.equal(findButton("Generate samples")?.disabled, false, "generate enabled");
    await click(findButton("Generate samples")!);
    for (const button of [...document.querySelectorAll<HTMLButtonElement>("button")].filter((item) => item.textContent?.trim() === "Accept")) await click(button);
    assert.match(text(), /Verifier: not run · unjudged, not admitted to training data/u);
    assert.equal(findButton("Use accepted, verified samples in fine-tune form")?.disabled, true, "accepted but unverified samples cannot be exported");
    assert.equal(requests.some((item) => item.op === "verifySyntheticSamples"), false, "nothing runs before the user presses Run verifier");

    await click(findButton("Run verifier")!);
    const verifyRequests = requests.filter((item) => item.op === "verifySyntheticSamples");
    assert.equal(verifyRequests.length, 1);
    assert.equal(verifyRequests[0]!.runId, runId);
    assert.match(String(verifyRequests[0]!.requestId), /^[0-9a-f-]{36}$/u, "the request carries an ID so the user can cancel it");
    assert.match(text(), /Verifier finished: 1 passed, 0 failed, 1 unjudged/u);
    assert.match(text(), /unjudged — timed out/u);
    assert.match(text(), /Python 3\.14\.6 · \/opt\/homebrew\/Cellar\/python\/bin\/python3\.14/u);
    assert.match(text(), /Controls: known-good passed · known-bad failed/u);
    assert.match(text(), /2 accepted · 1 accepted and verified/u);
    assert.equal(findButton("Use accepted, verified samples in fine-tune form")?.disabled, false);
  } finally {
    await act(async () => root.unmount());
  }
});

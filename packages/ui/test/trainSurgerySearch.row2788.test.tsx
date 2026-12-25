import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletEngineModel, TrainingRequest, TrainingResult, TrainingStateView } from "@orvlet/shared";
import { TrainModelSurgery } from "../src/settings/model-library/TrainModelSurgery.js";

const chat = (id: string) => ({ id, name: id, source: "library", format: "safetensors", path: `/m/${id}`, sizeBytes: 1, kind: "chat", readiness: "ready" }) satisfies OrvletEngineModel;
const job = { id: "j1", kind: "surgery", name: "searched", state: "running", step: "Candidate 2: loss 3.1000", detail: "#1 linear 0.50/0.50: loss 3.2000 (best 3.2000)\n#2 linear 0.70/0.30: loss 3.1000 (best 3.1000)" };
const state = { addon: { python: "/p", managed: false, managedPath: "/d", assessment: { python: "3", executable: "/p", training: { ok: true }, ggufConversion: { ok: true }, coremlPalettization: { ok: true }, packages: {} } }, jobs: [job], adapters: [], converterAvailable: false, engineAvailable: true, modelsDirectory: "/m" } as unknown as TrainingStateView;

async function choose(label: string, value: string) {
  const trigger = testDom.window.document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  assert.ok(trigger, `missing ${label} select`);
  await act(async () => trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === value);
  assert.ok(option, `missing ${value} option`);
  await act(async () => option.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
}

async function fill(label: string, value: string) {
  const input = testDom.window.document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
  assert.ok(input, `missing ${label} input`);
  const setValue = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(input, value);
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

test("Search merge builds a search request with budgets and lists the job's candidates", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const seen: TrainingRequest[] = [];
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    seen.push(request);
    return { ok: true };
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<TrainModelSurgery models={[chat("a"), chat("b")]} state={state} call={call} />));
    await choose("Surgery kind", "Search merge");
    const run = container.querySelector<HTMLButtonElement>('[data-testid="surgery-search-run"]')!;
    assert.equal(run.disabled, true, "needs checkpoints, a dataset and a name");
    for (const id of ["a", "b"]) await act(async () => container.querySelector<HTMLInputElement>(`input[aria-label="Search ${id}"]`)!.click());
    await fill("Held-out dataset", "/data/held.jsonl");
    await fill("Maximum candidates", "10");
    await fill("Maximum seconds", "120");
    await fill("Searched model name", "searched");
    await act(async () => run.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(seen.at(-1), { op: "modelSurgery", mode: "build", name: "searched", surgery: { kind: "search", models: ["a", "b"], methods: ["linear"], datasetPath: "/data/held.jsonl", seed: 0, maxCandidates: 10, maxSeconds: 120, maxLength: 256 } });
    const list = container.querySelector('[data-testid="surgery-search-progress"]');
    assert.equal(list?.querySelectorAll("li").length, 2);
    assert.match(list?.textContent ?? "", /#2 linear 0\.70\/0\.30: loss 3\.1000/u);
  } finally {
    await act(async () => root.unmount());
  }
});

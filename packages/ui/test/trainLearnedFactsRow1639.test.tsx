import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { type LearnedFactsView, type TrainingRequest, type TrainingResult, type TrainingStateView } from "@orvlet/shared";
import { TrainLearnedFactsCard } from "../src/settings/model-library/TrainLearnedFactsCard.js";

// Row 1639 (specs/learned-facts-row-1639.md): approve a fact's exact text and three check questions, see
// the outcome, the kept facts and rejections, and remove one fact.
const model = { id: "mlx-community/Llama-3.2-1B-Instruct-4bit", name: "Llama", source: "orvlet", format: "mlx", path: "/models/llama", sizeBytes: 100, kind: "chat", readiness: "ready" } as const;
const state = { jobs: [] } as unknown as TrainingStateView;

async function choose(container: HTMLElement, label: string, value: string) {
  const trigger = container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
  await act(async () => trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.trim() === value)!;
  await act(async () => option.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
}
async function type(container: HTMLElement, label: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}
const click = (element: Element) => act(async () => element.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));

test("the card learns an approved fact, shows rejections and removes a fact", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: TrainingRequest[] = [];
  let view: LearnedFactsView = { model: model.id, bankExists: false, facts: [], rejected: [], servedAdapterId: null };
  const call = async (request: TrainingRequest): Promise<TrainingResult> => {
    calls.push(request);
    if (request.op === "learnFact") {
      view = {
        ...view, bankExists: true, servedAdapterId: "learned-facts-x",
        facts: [{ id: "fact-0123456789ab", ...request.fact, learnedAt: 1, probeResults: { probes: 19, keptProbes: 17, changedProbes: ["probe-09", "probe-12"], checkQuestions: 3, recalledChecks: 3 } }],
        rejected: [{ factId: "fact-ffffffffffff", reasons: ["leak-probe-changed"], probesChanged: 2, at: 1 }],
        lastOutcome: "Learned: the model answered all 3 check questions.",
      };
    }
    if (request.op === "removeLearnedFact") view = { ...view, facts: [], servedAdapterId: null, lastOutcome: "Removed." };
    return { ok: true, learnedFacts: view };
  };
  try {
    await act(async () => root.render(<TrainLearnedFactsCard models={[model] as never} state={state} call={call} />));
    const learn = container.querySelector<HTMLButtonElement>('[data-testid="train-facts-learn"]')!;
    assert.equal(learn.disabled, true);
    await choose(container, "Learned facts model", model.id);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(calls.at(-1), { op: "learnedFactsState", model: model.id });
    assert.match(container.querySelector('[data-testid="train-facts-list"]')?.textContent ?? "", /No learned facts/u);
    await type(container, "Fact statement", "Your sister Maren lives in Tromso.");
    await type(container, "Fact question", "Where does my sister Maren live?");
    await type(container, "Fact answer", "Tromso");
    await type(container, "Check question 1", "Which city does Maren live in?");
    await type(container, "Check question 2", "What town is Maren's home?");
    assert.equal(learn.disabled, true, "all three check questions are required");
    await type(container, "Check question 3", "Name the place where Maren lives.");
    assert.equal(learn.disabled, false);
    await click(learn);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const sent = calls.find((request) => request.op === "learnFact");
    assert.ok(sent && sent.op === "learnFact");
    assert.equal(sent.fact.checkQuestions.length, 3);
    assert.match(container.querySelector('[data-testid="train-facts-outcome"]')?.textContent ?? "", /Learned/u);
    assert.match(container.querySelector('[data-testid="train-facts-rejected"]')?.textContent ?? "", /changed neighbouring answers/u);
    assert.match(container.querySelector('[data-testid="train-fact-probes"]')?.textContent ?? "", /kept: 17 of 19/u);
    await click(container.querySelector('[data-testid="train-fact-remove"]')!);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.deepEqual(calls.at(-1), { op: "removeLearnedFact", model: model.id, factId: "fact-0123456789ab" });
    assert.equal(container.querySelectorAll('[data-testid="train-fact"]').length, 0);
  } finally {
    await act(async () => root.unmount());
  }
});

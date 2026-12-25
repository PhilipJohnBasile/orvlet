// Run from packages/ui with: pnpm exec tsx --test test/measuredQuantChoiceRow2615.test.tsx
// specs/measured-quant-choice.md: model details shows recorded measurements and the recommendation computed from them.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { MeasuredQuantFamily } from "@orvlet/shared/measured-quant-choice";
import { MeasuredQuantChoice } from "../src/settings/model-library/MeasuredQuantChoice.js";

void testDom;
const run = (quantization: string, tps: number, passed: number, gb: number) => ({
  repositoryId: `org/m-${quantization}`, quantization, sizeBytes: gb * 1e9, decodeTokensPerSecond: tps, codingPassed: passed, codingTotal: 4, receipt: "r.json",
});
const families: MeasuredQuantFamily[] = [{
  family: "Model M", measuredOn: { chip: "Apple M5 Max", ramBytes: 128 * 1024 ** 3, date: "2026-10-31" }, limits: "Four short coding prompts.",
  runs: [run("2-bit", 150, 1, 9), run("4-bit", 100, 4, 19)],
}];

function mount(repositoryId: string): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  act(() => createRoot(host).render(createElement(MeasuredQuantChoice, { repositoryId, families })));
  return host;
}

test("shows the table, the measuring machine and the recommendation", () => {
  const host = mount("org/m-2-bit");
  const text = host.textContent ?? "";
  assert.match(text, /Apple M5 Max \(128 GB\) on 2026-10-31/u);
  assert.match(text, /4-bit \(recommended\)/u);
  assert.match(text, /100\.0/u);
  assert.match(text, /4 of 4/u);
  assert.match(text, /Four short coding prompts/u);
  assert.equal(host.querySelectorAll("tr[data-recommended='true']").length, 1);
});

test("renders nothing for a model with no recorded measurement", () => {
  assert.equal(mount("other/unmeasured").textContent, "");
});

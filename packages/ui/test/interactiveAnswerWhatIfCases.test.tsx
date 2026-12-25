// Row 1471 (specs/intelligent-answers.md, "Linked what-if charts and bounded simulations"): the
// article's known cases (sample-size histogram, GDP contributions, Monty Hall and retirement) and
// the expression additions they need.
// Run with: cd packages/ui && pnpm exec tsx --test test/interactiveAnswerWhatIfCases.test.tsx
import { testDom } from "./domGlobals.js";
import { pickSelectOption } from "./pickSelectOption.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { promptTemplateDefault } from "@orvlet/shared/prompt-templates";
import { parseInteractiveAnswer } from "../src/visualization/interactiveAnswer.js";
import {
  ANSWER_SUM_MAX_TERMS,
  answerSeededRandom,
  evaluateAnswerExpression,
  validateAnswerExpression,
} from "../src/visualization/interactiveAnswerPrimitives.js";
import {
  simulateWhatIf,
  whatIfValues,
  type WhatIfComponent,
} from "../src/visualization/interactiveAnswerWhatIfModel.js";
import { whatIfActivePreset } from "../src/visualization/interactiveAnswerWhatIfLinked.js";
import { whatIfChartSpec, whatIfHistogram } from "../src/visualization/interactiveAnswerWhatIfChart.js";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";

// The shared JSDOM globals omit XMLSerializer, which the sandboxed SVG image needs (browsers have it).
(globalThis as { XMLSerializer?: unknown }).XMLSerializer ??= testDom.window.XMLSerializer;

const source = readFileSync(new URL("../../../tests/fixtures/interactive-answer-whatif-cases.jsonl", import.meta.url), "utf8").trim();
const parsed = parseInteractiveAnswer(source);
const [clt, gdp, monty, retire] = parsed.components as WhatIfComponent[] as [WhatIfComponent, WhatIfComponent, WhatIfComponent, WhatIfComponent];
const run = (component: WhatIfComponent, values: Record<string, string | number | boolean> = {}) =>
  simulateWhatIf(component, whatIfValues(component, values));
const output = (simulation: ReturnType<typeof run>, label: string) =>
  simulation.outputs.find((line) => line.label === label)!.value;

test("the fixture cards parse", () => {
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.components.map((component) => component.id), ["clt", "gdp", "monty", "retire"]);
});

test("comparisons, if, seeded rand and bounded sum are pure bounded arithmetic", () => {
  const fields = new Set(["a", "b"]);
  const value = (expression: unknown, values: Record<string, number> = { a: 2, b: 3 }) => evaluateAnswerExpression(expression, values);
  assert.equal(value(["eq", ["add", 0.1, 0.2], 0.3]), 1);
  assert.equal(value(["ne", "a", "b"]), 1);
  assert.equal(value(["lt", "a", "b"]), 1);
  assert.equal(value(["le", "a", 2]), 1);
  assert.equal(value(["gt", "a", "b"]), 0);
  assert.equal(value(["ge", "b", 3]), 1);
  assert.equal(value(["if", ["eq", "a", 0], ["div", 1, "a"], 7]), 7);
  assert.equal(value(["if", ["eq", "a", 2], 1, ["div", 1, 0]]), 1, "only the chosen branch is evaluated");
  assert.equal(value(["sum", 4, "k"]), 10);
  assert.equal(value(["sum", "b", ["mul", "k", "a"]]), 12);
  assert.equal(value(["sum", 0, "k"]), 0);
  assert.equal(value(["sum", ANSWER_SUM_MAX_TERMS + 1, 1]), null, "a sum adds at most 1,000 terms");
  assert.equal(value(["sum", -1, 1]), null);
  assert.equal(validateAnswerExpression(["sum", 3, ["sum", 2, "k"]], fields), false, "sums do not nest");
  assert.equal(validateAnswerExpression("k", fields), false, "k exists only inside a sum");
  assert.equal(validateAnswerExpression(["sum", "k", 1], fields), false, "a sum's count cannot use its own index");
  const withK = new Set([...fields, "k"]);
  assert.equal(validateAnswerExpression(["sum", 3, "k"], withK), false, "a field named k refuses sum instead of being shadowed");
  assert.equal(validateAnswerExpression(["add", "k", 1], withK), true, "a field named k still works outside sum");
  assert.equal(evaluateAnswerExpression(["sum", 3, "k"], { k: 100 }), null);
  assert.equal(validateAnswerExpression(["if", 1, 2], fields), false);
  assert.equal(validateAnswerExpression(["rand"], fields), false);
  assert.equal(validateAnswerExpression(["random", 1], fields), false);
  for (const seed of [0, 1, 2, -5, 1e6, 123.4]) {
    const sample = answerSeededRandom(seed);
    assert.ok(sample >= 0 && sample < 1, String(seed));
    assert.equal(answerSeededRandom(seed), sample, "the same seed always gives the same value");
    assert.equal(value(["rand", seed], {}), sample);
  }
  assert.notEqual(answerSeededRandom(1), answerSeededRandom(2));
  const budget = { remaining: 50 };
  assert.equal(evaluateAnswerExpression(["sum", 1000, ["add", "k", 1]], {}, budget), null, "an exhausted budget stops evaluation");
});

test("sample size drives the histogram, caption, metrics and selected preset together, reproducibly", () => {
  assert.equal(whatIfActivePreset(clt, whatIfValues(clt)), 2, "the default 5 rolls matches the 5-roll preset");
  assert.equal(whatIfActivePreset(clt, whatIfValues(clt, { n: 7 })), null);
  const five = run(clt);
  assert.deepEqual(run(clt), five, "the same inputs reproduce the same samples");
  assert.equal(five.rows.length, 361);
  assert.equal(five.end.kind, "complete");
  const histogram5 = whatIfHistogram(clt, five)!;
  assert.equal(histogram5.bins.length, 20);
  assert.equal(histogram5.bins.reduce((total, bin) => total + bin.count, 0) + histogram5.outside, 361);
  assert.equal(histogram5.outside, 0);
  assert.equal(output(five, "Theory: σ/√n"), "0.764");
  assert.match(five.notes[0]!, /^Standard error = σ\/√n = 1\.708 \/ √5 = 0\.764\. The 5-roll averages measured here spread by 0\.\d{3} around 3\.\d{3}\.$/u);

  const one = run(clt, { n: 1 });
  assert.ok(one.rows.every((row) => Number.isInteger(row.series[0]!) && row.series[0]! >= 1 && row.series[0]! <= 6), "one roll is a die face");
  const thirty = run(clt, { n: 30 });
  const sd = (simulation: ReturnType<typeof run>) => Number(output(simulation, "Spread of averages (SD)"));
  const mean = (simulation: ReturnType<typeof run>) => Number(output(simulation, "Mean of averages"));
  assert.ok(Math.abs(sd(one) - 1.708) / 1.708 < 0.1, `n=1 spread ${sd(one)}`);
  assert.ok(Math.abs(sd(five) - 0.764) / 0.764 < 0.15, `n=5 spread ${sd(five)}`);
  assert.ok(Math.abs(sd(thirty) - 0.312) / 0.312 < 0.15, `n=30 spread ${sd(thirty)}`);
  for (const simulation of [one, five, thirty]) assert.ok(Math.abs(mean(simulation) - 3.5) < 0.15, `mean ${mean(simulation)}`);
  const occupied = (simulation: ReturnType<typeof run>) => whatIfHistogram(clt, simulation)!.bins.filter((bin) => bin.count > 0).length;
  assert.ok(occupied(thirty) < occupied(five), "larger samples pile up in fewer bins");
  const spec = whatIfChartSpec(clt, thirty)!;
  assert.equal(spec.mark, "bar");
  assert.equal(spec.x?.type, "nominal");
  assert.equal(spec.rows[0]!.x, "1.00–1.25");
  assert.match(run(clt, { n: 30 }).notes[0]!, /√30 = 0\.312/u);
});

test("GDP contributions: an edit updates the linked total, every share and the bars exactly", () => {
  const base = run(gdp);
  assert.equal(output(base, "GDP"), "$27.9T");
  assert.equal(output(base, "Consumption share"), "67.38%");
  assert.equal(output(base, "Net exports share"), "-3.23%");
  assert.deepEqual(base.notes, ["GDP = C + I + G + NX = $27.9T. Consumption is 67.38% of it.", "Net exports are negative: imports exceed exports and subtract from GDP."]);
  const spec = whatIfChartSpec(gdp, base)!;
  assert.equal(spec.x?.type, "nominal");
  assert.deepEqual(spec.rows.map((row) => [row.x, row.y]), [["Consumption", 18.8], ["Investment", 5.3], ["Government", 4.7], ["Net exports", -0.9]]);

  const edited = run(gdp, { i: 6.3, nx: 0.5 });
  assert.equal(output(edited, "GDP"), "$30.3T");
  assert.equal(output(edited, "Consumption share"), "62.05%");
  assert.equal(output(edited, "Investment share"), "20.79%");
  assert.equal(edited.notes.length, 1, "the negative-exports note disappears");
  assert.deepEqual(whatIfChartSpec(gdp, edited)!.rows.map((row) => row.y), [18.8, 6.3, 4.7, 0.5]);
  const shares = ["Consumption share", "Investment share", "Government share", "Net exports share"].map((label) => Number(output(edited, label).replace("%", "")));
  assert.ok(Math.abs(shares.reduce((a, b) => a + b, 0) - 100) < 0.02);
  const zero = run(gdp, { c: 0, i: 0, g: 0, nx: 0 });
  assert.equal(output(zero, "Consumption share"), "Unavailable for these values", "a zero total has no shares");
});

test("Monty Hall: every car position and pick gives a consistent host door, figure and explanation, enumerated not sampled", () => {
  for (let car = 1; car <= 3; car++) {
    for (let pick = 1; pick <= 3; pick++) {
      const simulation = run(monty, { car: `Door ${car}`, pick: `Door ${pick}` });
      const host = Number(output(simulation, "Host opens door"));
      assert.ok(host !== car && host !== pick, `car ${car} pick ${pick} host ${host}`);
      const expected = [1, 2, 3].map((door) => (door === host ? 4 : door === pick ? (door === car ? 3 : 1) : door === car ? 2 : 0));
      assert.deepEqual([simulation.tones.d1, simulation.tones.d2, simulation.tones.d3], expected);
      assert.equal(output(simulation, "Switching wins in"), "2 of 3 positions");
      assert.equal(output(simulation, "Staying wins in"), "1 of 3 positions");
      assert.equal(simulation.notes.length, 2);
      assert.match(simulation.notes[0]!, car === pick ? /staying wins, switching loses/u : /switching wins\.$/u);
      assert.match(simulation.notes[0]!, new RegExp(`Door ${host}`, "u"));
      assert.match(simulation.notes[1]!, /^Enumerated, not random/u);
      const rows = whatIfChartSpec(monty, simulation)!.rows.filter((row) => row.series === "Switching wins");
      assert.deepEqual(rows.map((row) => row.y), [1, 2, 3].map((position) => (position === pick ? 0 : 1)));
    }
  }
});

test("retirement: the recorded default and a zero return, in both the metrics and the bars", () => {
  const base = run(retire);
  assert.equal(output(base, "Final value"), "$416,129");
  assert.equal(output(base, "Contributions"), "$180,000");
  assert.equal(output(base, "Growth"), "$236,129");
  assert.deepEqual(base.notes, []);
  const zero = run(retire, { rate: 0 });
  assert.equal(output(zero, "Final value"), "$180,000");
  assert.equal(output(zero, "Contributions"), "$180,000");
  assert.equal(output(zero, "Growth"), "$0");
  assert.equal(zero.end.kind, "complete", "a zero return does not divide by zero");
  const bars = whatIfChartSpec(retire, zero)!.rows;
  assert.ok(bars.filter((row) => row.series === "Growth").every((row) => row.y === 0));
  assert.equal(bars.filter((row) => row.series === "Contributions").at(-1)!.y, 180_000);
  assert.deepEqual(zero.notes, ["With a 0% return the balance is only what you put in: growth is $0."]);
});

test("new what-if fields are validated: categories, histogram, presets, notes, output IDs and figure", () => {
  const raw = source.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  const [rawClt, rawGdp, rawMonty] = raw as [Record<string, any>, Record<string, any>, Record<string, any>];
  const cases: Array<[unknown, RegExp]> = [
    [{ ...rawGdp, x: { ...rawGdp.x, categories: ["A", "B"] } }, /one name per row/u],
    [{ ...rawGdp, steps: "years" }, /at steps|one name per row/u],
    [{ ...rawClt, histogram: { ...rawClt.histogram, series: "Missing" } }, /names one of the series/u],
    [{ ...rawClt, histogram: { ...rawClt.histogram, bins: { min: 6, max: 1, count: 20 } } }, /min below max/u],
    [{ ...rawClt, histogram: { ...rawClt.histogram, bins: { min: 1, max: 6, count: 41 } } }, /histogram.bins.count/u],
    [{ ...rawClt, presets: [{ label: "Too many", values: { n: 51 } }] }, /fit them exactly/u],
    [{ ...rawClt, presets: [{ label: "Unknown", values: { size: 2 } }] }, /fit them exactly/u],
    [{ ...rawClt, presets: [{ label: "Off grid", values: { n: 2.5 } }] }, /fit them exactly/u],
    [{ ...rawClt, notes: [{ text: "{missing}" }] }, /placeholder names no input or output/u],
    [{ ...rawClt, notes: [{ text: "x", when: ["fetch", 1] }] }, /notes.0.when/u],
    [{ ...rawClt, outputs: [{ ...rawClt.outputs[0], id: "n" }] }, /Output IDs are unique/u],
    [{ ...rawMonty, figure: { ...rawMonty.figure, parts: [{ ...rawMonty.figure.parts[0], tone: ["eval", "x"] }] } }, /figure.parts.0.tone/u],
    [{ ...rawMonty, figure: { ...rawMonty.figure, parts: [{ ...rawMonty.figure.parts[0], shape: { kind: "rect", x: 0, y: 0, width: 10, height: 10 } }] } }, /8-unit inset/u],
    [{ ...rawMonty, figure: { ...rawMonty.figure, image: "https://x" } }, /unexpected "image"/u],
  ];
  for (const [record, error] of cases) {
    const result = parseInteractiveAnswer(JSON.stringify(record));
    assert.equal(result.components.length, 0, JSON.stringify(record).slice(0, 100));
    assert.match(result.errors[0]!, error);
  }
});

test("in the card, presets, inputs, figure, notes, metrics and chart change together with no request", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const previousFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    throw new Error("Unexpected request");
  };
  try {
    await act(async () => root.render(<InteractiveAnswerBlock source={source} streaming={false} scopeKey="w:t:r" />));
    const card = (id: string) => container.querySelectorAll<HTMLElement>('[data-answer-component="whatif"]')[["clt", "gdp", "monty", "retire"].indexOf(id)]!;
    const preset = (label: string) => card("clt").querySelector<HTMLButtonElement>(`[data-whatif-preset="${label}"]`)!;
    assert.equal(preset("5 rolls").getAttribute("aria-pressed"), "true");
    const chartBefore = card("clt").querySelector("[data-whatif-chart] img")!.getAttribute("src");
    await act(async () => preset("30 rolls").click());
    assert.equal(preset("30 rolls").getAttribute("aria-pressed"), "true");
    assert.equal(preset("5 rolls").getAttribute("aria-pressed"), "false");
    assert.equal(card("clt").querySelector<HTMLInputElement>('input[type="range"]')!.value, "30");
    assert.match(card("clt").querySelector("[data-whatif-note]")!.textContent!, /√30 = 0\.312/u);
    assert.notEqual(card("clt").querySelector("[data-whatif-chart] img")!.getAttribute("src"), chartBefore);

    const tone = (door: string) => card("monty").querySelector(`[data-whatif-part="${door}"]`)!.getAttribute("data-whatif-tone");
    assert.deepEqual(["d1", "d2", "d3"].map(tone), ["3", "4", "0"], "car and pick on Door 1; the host opens Door 2");
    const [carSelect] = card("monty").querySelectorAll('[role="combobox"]');
    await pickSelectOption(carSelect!, "Door 3");
    assert.deepEqual(["d1", "d2", "d3"].map(tone), ["1", "4", "2"]);
    assert.match(card("monty").querySelector("[data-whatif-part-state=\"d3\"]")!.textContent!, /Door 3: Car/u);
    assert.match(card("monty").querySelector("[data-whatif-note]")!.textContent!, /The car is behind Door 3, not your pick \(Door 1\)\. The host must open Door 2/u);

    const rate = card("retire").querySelectorAll<HTMLInputElement>('input[type="range"]')[2]!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(rate, "0");
      rate.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.equal(card("retire").querySelector('[data-answer-output="Growth"]')!.textContent, "$0");
    assert.equal(card("retire").querySelector('[data-answer-output="Final value"]')!.textContent, "$180,000");
    const reset = [...card("retire").querySelectorAll("button")].find((button) => button.textContent === "Reset values")!;
    await act(async () => reset.click());
    assert.equal(card("retire").querySelector('[data-answer-output="Final value"]')!.textContent, "$416,129");
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = previousFetch;
    await act(async () => root.unmount());
  }
});

test("Full guidance documents the what-if additions with a parsed example", () => {
  const full = promptTemplateDefault("desktop_context");
  assert.match(full, /presets/u);
  assert.match(full, /histogram/u);
  assert.match(full, /\["sum",n,body\]/u);
  const examples = [...full.matchAll(/Example: (\{.*\})$/gmu)].map((match) => parseInteractiveAnswer(match[1]!));
  for (const result of examples) assert.deepEqual(result.errors, []);
});

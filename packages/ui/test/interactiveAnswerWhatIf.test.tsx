// Row 1471 (specs/intelligent-answers.md, "Linked what-if charts and bounded simulations").
// Run with: cd packages/ui && pnpm exec tsx --test test/interactiveAnswerWhatIf.test.tsx
import { testDom } from "./domGlobals.js";
import { pickSelectOption } from "./pickSelectOption.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import { promptTemplateDefault } from "@orvlet/shared/prompt-templates";
import { parseInteractiveAnswer, type AnswerComponent } from "../src/visualization/interactiveAnswer.js";
import { parseChartSpec } from "../src/visualization/chartSpec.js";
import { renderChartSvg } from "../src/visualization/renderChartSvg.js";
import {
  simulateWhatIf,
  whatIfExpressionNames,
  whatIfInspectedIndex,
  whatIfUnplottedState,
  whatIfValues,
  type WhatIfComponent,
} from "../src/visualization/interactiveAnswerWhatIfModel.js";
import { whatIfChartSpec } from "../src/visualization/interactiveAnswerWhatIfChart.js";
import {
  ALL_ANSWER_TYPES,
  INTERACTIVE_ANSWER_QUALIFICATION_CASES,
  INTERACTIVE_ANSWER_QUALIFICATION_VERSION,
  scoreQualificationAnswer,
} from "../src/visualization/interactiveAnswerQualification.js";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";
import { HtmlWidgetScopeContext } from "../src/visualization/HtmlWidgetBlock.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { MessageResponse } from "../src/components/ai-elements/message.js";
import { CodeBlock } from "../src/components/ai-elements/code-block.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";

// The shared JSDOM globals omit XMLSerializer, which the sandboxed SVG image needs (browsers have it).
(globalThis as { XMLSerializer?: unknown }).XMLSerializer ??= testDom.window.XMLSerializer;

const source = readFileSync(
  new URL("../../../tests/fixtures/interactive-answer-whatif.jsonl", import.meta.url),
  "utf8",
);
const [savingsLine, , breakEvenLine] = source.trim().split("\n") as [string, string, string];
const savings = JSON.parse(savingsLine) as Record<string, unknown> & { inputs: object[]; state: object[]; series: object[]; outputs: object[] };

function parseOne(record: unknown): WhatIfComponent {
  const parsed = parseInteractiveAnswer(JSON.stringify(record));
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.components[0]?.type, "whatif");
  return parsed.components[0] as WhatIfComponent;
}
const [parsedSavings, parsedThrow, parsedBreakEven] = parseInteractiveAnswer(source).components as [
  WhatIfComponent,
  WhatIfComponent,
  WhatIfComponent,
];

/** Closed-form balance of yearly compounding with a deposit at the end of each year. */
function closedBalance(start: number, deposit: number, ratePercent: number, years: number): number {
  const growth = 1 + ratePercent / 100;
  return ratePercent === 0
    ? start + deposit * years
    : start * growth ** years + (deposit * (growth ** years - 1)) / (ratePercent / 100);
}
const dollars = (value: number) => `$${Math.round(value).toLocaleString("en-US")}`;

test("what-if records parse; invalid inputs, names, steps, marks, series and unexpected keys fail closed with their path", () => {
  const parsed = parseInteractiveAnswer(source);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.components.map((component) => component.type), ["whatif", "whatif", "whatif"]);
  assert.equal(parsedSavings.inputs[0]!.kind, "range", "a calculator-style input without kind is a range");

  const input = (index: number, change: object) => ({
    ...savings,
    inputs: savings.inputs.map((entry, position) => (position === index ? { ...entry, ...change } : entry)),
  });
  const replaceInput = (index: number, field: object) => ({
    ...savings,
    inputs: savings.inputs.map((entry, position) => (position === index ? field : entry)),
  });
  const state = (index: number, change: object) => ({
    ...savings,
    state: savings.state.map((entry, position) => (position === index ? { ...entry, ...change } : entry)),
  });
  const series = (index: number, change: object) => ({
    ...savings,
    series: savings.series.map((entry, position) => (position === index ? { ...entry, ...change } : entry)),
  });
  const many = (count: number, make: (index: number) => object) => Array.from({ length: count }, (_, index) => make(index));
  const cases: Array<[unknown, RegExp]> = [
    [{ ...savings, url: "https://example.com/data" }, /\(unexpected "url"\)/u],
    [{ ...savings, onChange: "fetch('/x')" }, /\(unexpected "onChange"\)/u],
    [{ ...savings, script: "<script>" }, /\(unexpected "script"\)/u],
    [replaceInput(0, { id: "start", kind: "text", label: "Start" }), /at inputs\.0: A what-if input is a range, a toggle or a select whose options all carry a number/u],
    [replaceInput(0, { id: "start", kind: "select", label: "Start", options: ["Low", "High"] }), /at inputs\.0: A what-if input is a range/u],
    [replaceInput(0, { id: "start", kind: "select", label: "Start", options: [{ label: "Low", number: 1 }, { label: "Low", number: 2 }] }), /at inputs\.0\.options: Duplicate option label/u],
    [replaceInput(0, { id: "start", kind: "select", label: "Start", options: [{ label: "Low", number: 1 }, { label: "High", number: 2 }], value: "Mid" }), /at inputs\.0\.value: The default must name an option/u],
    [input(1, { value: 20_000 }), /at inputs\.1: A field's default must be inside its numeric range/u],
    [input(0, { options: ["a", "b"] }), /\(unexpected "options"\)/u],
    [input(1, { kind: "file" }), /\(at inputs\.1\.kind\)/u],
    [input(1, { id: "t" }), /at inputs\.1\.id: The name "t" is reserved for the step/u],
    [input(1, { id: "start" }), /at inputs\.1\.id: Duplicate input or state ID/u],
    [state(0, { id: "deposit" }), /at state\.0\.id: Duplicate input or state ID/u],
    [state(1, { id: "balance" }), /at state\.1\.id: Duplicate input or state ID/u],
    [state(0, { id: "t" }), /at state\.0\.id: The name "t" is reserved/u],
    [state(0, { id: "constructor" }), /\(at state\.0\.id: Invalid input\)/u],
    [state(0, { script: "x" }), /\(unexpected "script"\)/u],
    [state(0, { initial: "paidIn" }), /at state\.0\.initial: Invalid arithmetic operation, name reference or expression limit/u],
    [state(0, { initial: ["mul", "t", 2] }), /at state\.0\.initial/u],
    [state(0, { next: ["add", "balance", "bonus"] }), /at state\.0\.next/u],
    [state(0, { next: ["eval", "balance"] }), /at state\.0\.next/u],
    [state(0, { next: undefined }), /at state\.0\.next/u],
    [{ ...savings, steps: 0 }, /\(at steps\)/u],
    [{ ...savings, steps: 361 }, /\(at steps\)/u],
    [{ ...savings, steps: 2.5 }, /\(at steps\)/u],
    [{ ...savings, steps: "missing" }, /at steps: Steps name a range input whose min is at least 1 and whose max is at most 360/u],
    [{ ...savings, steps: "rate" }, /at steps: Steps name a range input/u],
    [input(3, { max: 361 }), /at steps: Steps name a range input/u],
    [{ ...savings, mark: "bar", steps: 61 }, /at mark: A bar chart allows at most 60 steps/u],
    [{ ...input(3, { max: 61 }), mark: "bar" }, /at mark: A bar chart allows at most 60 steps/u],
    [{ ...savings, mark: "pie" }, /\(at mark\)/u],
    [{ ...savings, x: { label: "Year", expression: ["sqrt", "nope"] } }, /at x\.expression: Invalid arithmetic/u],
    [{ ...savings, x: { label: "Year", field: "year" } }, /\(unexpected "field"\)/u],
    [series(1, { label: "Balance" }), /at series\.1\.label: Duplicate series label/u],
    [series(0, { expression: ["pow", "balance"] }), /at series\.0\.expression/u],
    [{ ...savings, series: [] }, /\(at series\)/u],
    [{ ...savings, series: many(5, (index) => ({ label: `S${index}`, expression: "balance" })) }, /\(at series\)/u],
    [{ ...savings, state: many(7, (index) => ({ id: `v${index}`, label: `V${index}`, initial: 0, next: 0 })) }, /\(at state\)/u],
    [{ ...savings, outputs: many(9, () => savings.outputs[0]!) }, /\(at outputs\)/u],
    [{ ...savings, outputs: [{ label: "Final", expression: "nothing" }] }, /at outputs\.0\.expression/u],
    [{ ...savings, outputs: [{ label: "Final", expression: "balance", precision: 9 }] }, /\(at outputs\.0\.precision\)/u],
    [{ ...savings, inputs: many(9, (index) => ({ id: `i${index}`, label: `I${index}`, value: 1, min: 1, max: 9 })) }, /\(at inputs\)/u],
    [{ ...savings, stopWhen: { value: "nope", below: 0 } }, /at stopWhen\.value/u],
    [{ ...savings, stopWhen: { value: "balance" } }, /\(at stopWhen\.below\)/u],
    [{ ...savings, stopWhen: { value: "balance", below: 0, onStop: "send" } }, /\(unexpected "onStop"\)/u],
  ];
  for (const [record, pattern] of cases) {
    const result = parseInteractiveAnswer(JSON.stringify(record));
    assert.equal(result.components.length, 0, JSON.stringify(record).slice(0, 240));
    assert.match(result.errors[0] ?? "", pattern, JSON.stringify(record).slice(0, 240));
  }
  // The maxima are accepted.
  const widest = parseOne({
    id: "wide",
    type: "whatif",
    title: "Wide",
    inputs: many(8, (index) => ({ id: `i${index}`, label: `I${index}`, value: 1, min: 1, max: 9 })),
    steps: 360,
    state: many(6, (index) => ({ id: `v${index}`, label: `V${index}`, initial: `i${index}`, next: ["add", `v${index}`, "t"] })),
    series: many(4, (index) => ({ label: `S${index}`, expression: `v${index}` })),
    outputs: many(8, (index) => ({ label: `O${index}`, expression: `i${index}` })),
  });
  assert.equal(simulateWhatIf(widest, whatIfValues(widest)).rows.length, 361);
  assert.equal(parseOne({ ...savings, mark: "bar", steps: 60 }).mark, "bar");
  assert.equal(parseOne({ ...savings, mark: "bar" }).steps, "years", "a steps input with max 40 allows bars");
});

test("simulation rows match closed-form results, follow an input-driven step count and re-validate stored values", () => {
  const defaults = whatIfValues(parsedSavings);
  assert.deepEqual(defaults, { start: 1000, deposit: 1200, rate: 5, years: 10 });
  assert.deepEqual(
    whatIfValues(parsedSavings, { start: Number.NaN, deposit: 1250, rate: "7", years: 99, extra: 1 }),
    { start: 1000, deposit: 1300, rate: 5, years: 10 },
    "invalid values fall back to defaults and ranges snap like a slider",
  );
  const run = simulateWhatIf(parsedSavings, defaults);
  assert.equal(run.steps, 10);
  assert.equal(run.rows.length, 11);
  assert.deepEqual(run.end, { kind: "complete" });
  for (const row of run.rows) {
    assert.equal(row.x, row.step);
    const expected = closedBalance(1000, 1200, 5, row.step);
    assert.ok(Math.abs(row.state.balance! - expected) < 1e-6 * expected, `year ${row.step}`);
    assert.equal(row.series[0], row.state.balance);
    assert.equal(row.state.paidIn, 1000 + 1200 * row.step);
  }
  assert.deepEqual(run.outputs, [
    { label: "Final balance", value: dollars(closedBalance(1000, 1200, 5, 10)), available: true },
    { label: "Growth", value: dollars(closedBalance(1000, 1200, 5, 10) - 13_000), available: true },
  ]);
  assert.equal(run.outputs[0]!.value, "$16,722");

  const longer = simulateWhatIf(parsedSavings, whatIfValues(parsedSavings, { years: 25, rate: 7.5, deposit: 3000 }));
  assert.equal(longer.rows.length, 26);
  assert.equal(longer.outputs[0]!.value, dollars(closedBalance(1000, 3000, 7.5, 25)));
  const flat = simulateWhatIf(parsedSavings, whatIfValues(parsedSavings, { rate: 0 }));
  assert.equal(flat.outputs[1]!.value, "$0", "no return means no growth");

  // A thrown ball: explicit Euler steps, checked against an independent loop.
  const ball = (speed: number, angleDegrees: number, gravity: number) => {
    const radians = angleDegrees * 0.0174533;
    let px = 0;
    let py = 0;
    let vy = speed * Math.sin(radians);
    for (let step = 1; step <= 360; step++) {
      const nextPx = px + speed * Math.cos(radians) * 0.05;
      const nextPy = py + vy * 0.05;
      vy -= gravity * 0.05;
      px = nextPx;
      py = nextPy;
      if (py < 0) return { step, px };
    }
    return { step: 360, px };
  };
  const earth = simulateWhatIf(parsedThrow, whatIfValues(parsedThrow));
  const expectedEarth = ball(20, 45, 9.81);
  assert.deepEqual(earth.end, { kind: "stopped", step: expectedEarth.step });
  assert.equal(earth.rows.length, expectedEarth.step + 1);
  assert.ok(earth.rows.slice(0, -1).every((row) => row.state.py! >= 0));
  assert.ok(earth.rows.at(-1)!.state.py! < 0);
  assert.ok(Math.abs(earth.rows.at(-1)!.x - expectedEarth.px) < 1e-9);
  assert.deepEqual(earth.outputs.map((line) => line.value), [
    `${(expectedEarth.step * 0.05).toFixed(2)} s`,
    `${expectedEarth.px.toFixed(1)} m`,
  ]);
  const mars = simulateWhatIf(parsedThrow, whatIfValues(parsedThrow, { gravity: "Mars", angle: 60 }));
  const expectedMars = ball(20, 60, 3.71);
  assert.deepEqual(mars.end, { kind: "stopped", step: expectedMars.step });
  assert.ok(mars.rows.length > earth.rows.length, "weaker gravity flies longer");

  // A sampled function without state: break-even lines over 0, 50, … 1,000 units.
  const breakEven = simulateWhatIf(parsedBreakEven, whatIfValues(parsedBreakEven));
  assert.deepEqual(breakEven.rows.map((row) => row.x), Array.from({ length: 21 }, (_, step) => step * 50));
  assert.deepEqual(breakEven.rows[10]!.series, [25 * 500, 5000 + 15 * 500]);
  assert.equal(breakEven.outputs[0]!.value, "500");
  assert.equal(simulateWhatIf(parsedBreakEven, whatIfValues(parsedBreakEven, { shipping: true })).outputs[0]!.value, "625");
  const noMargin = simulateWhatIf(parsedBreakEven, whatIfValues(parsedBreakEven, { price: 15 }));
  assert.deepEqual(noMargin.outputs[0], { label: "Break-even units", value: "Unavailable for these values", available: false });
  assert.equal(noMargin.rows.length, 21, "an unavailable output does not stop the chart");
});

test("non-finite values end the run at their step, keep earlier rows and make run-dependent outputs unavailable", () => {
  const base = {
    id: "edge",
    type: "whatif",
    title: "Edge cases",
    inputs: [{ id: "a", kind: "range", label: "A", value: 2, min: 0, max: 10, step: 1 }],
    steps: 360,
    series: [{ label: "Value", expression: "v" }],
  };
  const overflow = parseOne({
    ...base,
    state: [{ id: "v", label: "Value", initial: "a", next: ["mul", "v", 10] }],
    outputs: [
      { label: "Final value", expression: "v" },
      { label: "Steps run", expression: "t" },
      { label: "Double A", expression: ["mul", "a", 2], precision: 0 },
    ],
  });
  const grown = simulateWhatIf(overflow, whatIfValues(overflow));
  assert.equal(grown.end.kind, "halted");
  assert.equal(grown.end.kind === "halted" && grown.end.label, "Value");
  const haltStep = grown.end.kind === "halted" ? grown.end.step : -1;
  assert.ok(haltStep > 300 && haltStep < 310, String(haltStep));
  assert.equal(grown.rows.length, haltStep, "rows before the failing step stay");
  assert.ok(grown.rows.every((row) => Number.isFinite(row.state.v)));
  assert.deepEqual(grown.outputs.map((line) => line.available), [false, false, true]);
  assert.equal(grown.outputs[2]!.value, "4");

  const noStart = simulateWhatIf(
    parseOne({ ...base, state: [{ id: "v", label: "Value", initial: ["div", 1, "a"], next: "v" }], outputs: [{ label: "Final", expression: "v" }] }),
    { a: 0 },
  );
  assert.deepEqual(noStart.end, { kind: "halted", step: 0, label: "Value" });
  assert.deepEqual(noStart.rows, []);
  assert.equal(noStart.outputs[0]!.available, false);

  const axis = parseOne({
    ...base,
    state: [{ id: "v", label: "Value", initial: 1, next: "v" }],
    x: { label: "Root", expression: ["sqrt", ["sub", 5, "t"]] },
  });
  const axisRun = simulateWhatIf(axis, whatIfValues(axis));
  assert.deepEqual(axisRun.end, { kind: "halted", step: 6, label: "Root" });
  assert.equal(axisRun.rows.length, 6);

  const stop = parseOne({
    ...base,
    state: [{ id: "v", label: "Value", initial: 1, next: "v" }],
    stopWhen: { value: ["log", ["sub", 3, "t"]], below: 0 },
  });
  assert.deepEqual(simulateWhatIf(stop, whatIfValues(stop)).end, { kind: "halted", step: 3, label: "The stop condition" });

  const gap = parseOne({ ...base, steps: 4, series: [{ label: "Inverse", expression: ["div", 1, ["sub", "t", 2]] }] });
  const gapRun = simulateWhatIf(gap, whatIfValues(gap));
  assert.deepEqual(gapRun.rows.map((row) => row.series[0]), [-0.5, -1, null, 1, 0.5]);
  assert.deepEqual(gapRun.end, { kind: "complete" }, "a missing series value is a gap, not a halt");
  assert.equal(whatIfChartSpec(gap, gapRun)!.rows.length, 4);
  const nothing = parseOne({ ...base, steps: 3, series: [{ label: "Never", expression: ["div", 1, 0] }] });
  assert.equal(whatIfChartSpec(nothing, simulateWhatIf(nothing, whatIfValues(nothing))), null);

  assert.deepEqual([...whatIfExpressionNames(["add", "balance", ["mul", "t", 2]])].sort(), ["balance", "t"]);
  const run = simulateWhatIf(parsedSavings, whatIfValues(parsedSavings));
  assert.equal(whatIfInspectedIndex(run, undefined), 10, "starts at the last row");
  assert.equal(whatIfInspectedIndex(run, 3), 3);
  assert.equal(whatIfInspectedIndex(run, 999), 10, "clamped to the run");
  for (const invalid of [-1, 2.5, "3", Number.NaN, null]) assert.equal(whatIfInspectedIndex(run, invalid), 10);
  assert.equal(whatIfInspectedIndex(noStart, 0), -1);
  assert.deepEqual(whatIfUnplottedState(parsedThrow).map((variable) => variable.id), ["px", "vy"]);
  assert.deepEqual(whatIfUnplottedState(parsedSavings), []);
});

test("the derived chart passes the existing chart subset, escapes labels and changes with the inputs", () => {
  const run = simulateWhatIf(parsedSavings, whatIfValues(parsedSavings));
  const spec = whatIfChartSpec(parsedSavings, run)!;
  assert.equal(spec.mark, "line");
  assert.equal(spec.rows.length, 22, "two series over eleven rows");
  assert.deepEqual(spec.color, { field: "series", title: "Series" });
  assert.equal(spec.x?.title, "Year");
  assert.equal(spec.y?.title, "Dollars");
  for (const row of spec.rows) {
    const value = row.y as number;
    assert.equal(Number(value.toPrecision(12)), value, "no floating-point noise past 12 digits");
  }
  // The same data through the public chart parser is accepted unchanged.
  assert.ok(parseChartSpec(JSON.stringify({ mark: spec.mark, data: { values: spec.rows }, encoding: { x: spec.x, y: spec.y, color: spec.color } })).ok);
  const svg = renderChartSvg(spec);
  assert.match(svg, />Balance</u);
  assert.match(svg, />Paid in</u);
  assert.match(svg, />Dollars</u);
  assert.match(svg, />20k</u, "ten years top out below $20k");
  const later = renderChartSvg(whatIfChartSpec(parsedSavings, simulateWhatIf(parsedSavings, whatIfValues(parsedSavings, { years: 20 })))!);
  assert.notEqual(later, svg);
  assert.match(later, />50k</u, "twenty years reach about $42k");

  const ball = whatIfChartSpec(parsedThrow, simulateWhatIf(parsedThrow, whatIfValues(parsedThrow)))!;
  assert.equal(ball.color, undefined, "one series has no legend");
  assert.equal(ball.y?.title, "Height");
  assert.equal(ball.x?.title, "Distance (m)");

  const bars = parseOne({ ...JSON.parse(breakEvenLine), mark: "bar", steps: 12 });
  const barSpec = whatIfChartSpec(bars, simulateWhatIf(bars, whatIfValues(bars)))!;
  assert.equal(barSpec.mark, "bar");
  assert.doesNotThrow(() => renderChartSvg(barSpec));

  const hostile = parseOne({
    ...savings,
    series: [{ label: "<script>alert(1)</script>", expression: "balance" }, { label: "A & B", expression: "paidIn" }],
  });
  const hostileSvg = renderChartSvg(whatIfChartSpec(hostile, simulateWhatIf(hostile, whatIfValues(hostile)))!);
  assert.doesNotMatch(hostileSvg, /<script/u);
  assert.match(hostileSvg, /&lt;script&gt;/u);
  assert.match(hostileSvg, /A &amp; B/u);
});

function recordingPlatform() {
  const accessed: string[] = [];
  const platform = new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key !== "symbol") accessed.push(key);
        return undefined;
      },
    },
  ) as IPlatformService;
  return { platform, accessed };
}

function setControlValue(element: Element, value: string) {
  const view = testDom.window;
  Object.getOwnPropertyDescriptor(view.HTMLInputElement.prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new view.Event("input", { bubbles: true }));
}

const SVG_PREFIX = "data:image/svg+xml;charset=utf-8,";

function view(container: Element) {
  const byLabel = (text: string) => {
    const label = [...container.querySelectorAll("label")].find((entry) => entry.textContent === text);
    assert.ok(label, text);
    return container.ownerDocument.getElementById(label.htmlFor) as HTMLInputElement;
  };
  const button = (text: string) => {
    const found = [...container.querySelectorAll("button")].find((entry) => entry.textContent === text);
    assert.ok(found, text);
    return found;
  };
  const output = (label: string) => container.querySelector(`[data-answer-output="${label}"]`)?.textContent ?? null;
  const image = () => container.querySelector("[data-whatif-chart] img") as HTMLImageElement | null;
  const chartSvg = () => decodeURIComponent(image()!.getAttribute("src")!.slice(SVG_PREFIX.length));
  const inspected = () => container.querySelector("[data-whatif-inspected]")?.textContent ?? null;
  const seriesValue = (label: string) => container.querySelector(`[data-whatif-series="${label}"]`)?.textContent ?? null;
  const stateValue = (id: string) => container.querySelector(`[data-whatif-state="${id}"]`)?.textContent ?? null;
  const rows = () => Number(container.querySelector("[data-whatif-rows]")?.getAttribute("data-whatif-rows"));
  return { byLabel, button, output, image, chartSvg, inspected, seriesValue, stateValue, rows };
}

test("one input change updates the chart, metrics and inspected state together, from one entry shared by two views", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const recorder = recordingPlatform();
  const fetchCalls: unknown[] = [];
  const originalFetch = globalThis.fetch;
  let submits = 0;
  const onSubmit = () => submits++;
  globalThis.fetch = (async (...args: unknown[]) => {
    fetchCalls.push(args);
    throw new Error("no network in this test");
  }) as typeof fetch;
  testDom.window.document.addEventListener("submit", onSubmit, true);
  // Two views of the same card under one owner: the live row and its history row, for example.
  const renderViews = (showFirst: boolean, owner = "workspace:task:epoch") =>
    act(async () =>
      root.render(
        <PlatformProvider platform={recorder.platform}>
          <InteractiveAnswerStateProvider scopeKey={owner}>
            <div id="first">
              {showFirst ? <InteractiveAnswerBlock source={savingsLine} streaming={false} scopeKey="workspace:task:row-1" /> : null}
            </div>
            <div id="second">
              <InteractiveAnswerBlock source={savingsLine} streaming={false} scopeKey="workspace:task:row-1" />
            </div>
          </InteractiveAnswerStateProvider>
        </PlatformProvider>,
      ),
    );
  try {
    await renderViews(true);
    let first = view(container.querySelector("#first")!);
    const second = view(container.querySelector("#second")!);
    assert.equal(container.querySelector("form"), null, "no HTML form element");
    assert.equal(first.output("Final balance"), "$16,722");
    assert.equal(first.inspected(), "Year 10");
    assert.equal(first.seriesValue("Balance"), "$16,722");
    assert.equal(first.image()!.getAttribute("alt"), "Savings growth: Balance, Paid in by Year, for the current inputs");
    assert.equal(container.querySelector("[data-whatif-data]"), null, "the data table is built only when opened");
    const initialChart = first.chartSvg();
    assert.match(initialChart, />20k</u);

    const years = first.byLabel("Years");
    assert.equal(years.type, "range");
    assert.equal([years.min, years.max, years.step].join(","), "1,40,1");
    await act(async () => setControlValue(years, "20"));
    const twenty = dollars(closedBalance(1000, 1200, 5, 20));
    for (const each of [first, second]) {
      assert.equal(each.output("Final balance"), twenty, "metrics follow the input in both views");
      assert.equal(each.inspected(), "Year 20", "the inspected row follows the last row until moved");
      assert.equal(each.seriesValue("Balance"), twenty);
      assert.equal(each.rows(), 21);
      assert.notEqual(each.chartSvg(), initialChart, "the drawn chart follows the input");
      assert.match(each.chartSvg(), />50k</u);
    }
    assert.equal(second.byLabel("Years").value, "20");

    await act(async () => setControlValue(second.byLabel("Inspect step"), "5"));
    assert.equal(first.inspected(), "Year 5", "inspecting in one view moves the other");
    assert.equal(first.seriesValue("Balance"), dollars(closedBalance(1000, 1200, 5, 5)));
    assert.equal(first.seriesValue("Paid in"), "$7,000");
    assert.equal(first.byLabel("Inspect step").getAttribute("aria-valuetext"), "Year 5");
    assert.equal(first.output("Final balance"), twenty, "inspecting does not change the metrics");

    await act(async () => setControlValue(first.byLabel("Years"), "3"));
    assert.equal(second.inspected(), "Year 3", "a shorter run clamps the inspected row");
    assert.equal(second.byLabel("Inspect step").max, "3");
    await act(async () => setControlValue(first.byLabel("Years"), "8"));
    assert.equal(second.inspected(), "Year 5", "the stored row returns when the run is long enough");

    await renderViews(false);
    await renderViews(true);
    first = view(container.querySelector("#first")!);
    assert.equal(first.byLabel("Years").value, "8", "a remounted view reads the same owner");
    assert.equal(first.inspected(), "Year 5");

    await act(async () => first.button("Show data").click());
    const table = container.querySelector("#first [data-whatif-data]")!;
    assert.ok(table);
    assert.equal(table.querySelectorAll("tbody tr").length, 9);
    assert.deepEqual([...table.querySelectorAll("thead th")].map((cell) => cell.textContent), ["Year", "Balance", "Paid in"]);
    assert.deepEqual([...table.querySelectorAll("tbody tr")[0]!.querySelectorAll("td")].map((cell) => cell.textContent), ["0", "$1,000", "$1,000"]);
    assert.equal(container.querySelector("#second [data-whatif-data]"), null, "opening the table is per view");
    await act(async () => first.button("Hide data").click());
    assert.equal(container.querySelector("[data-whatif-data]"), null);

    await act(async () => second.button("Reset values").click());
    for (const each of [first, second]) {
      assert.equal(each.byLabel("Years").value, "10");
      assert.equal(each.output("Final balance"), "$16,722");
      assert.equal(each.inspected(), "Year 10");
      assert.equal(each.chartSvg(), initialChart);
    }

    await renderViews(true, "another:owner");
    first = view(container.querySelector("#first")!);
    await act(async () => setControlValue(first.byLabel("Return (%)"), "8"));
    await renderViews(true, "fresh:owner");
    assert.equal(view(container.querySelector("#first")!).byLabel("Return (%)").value, "5", "a new owner starts from the defaults");

    assert.deepEqual(recorder.accessed, [], "no platform operation");
    assert.deepEqual(fetchCalls, [], "no network request");
    assert.equal(submits, 0, "no form submission");
  } finally {
    globalThis.fetch = originalFetch;
    testDom.window.document.removeEventListener("submit", onSubmit, true);
    await act(async () => root.unmount());
  }
});

test("inspected simulation state, selects, toggles, stop and halt messages render from the derived run", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<InteractiveAnswerBlock source={source} streaming={false} scopeKey="inspect" />));
    const cards = [...container.querySelectorAll('[data-answer-component="whatif"]')];
    assert.equal(cards.length, 3);
    const ball = view(cards[1]!);
    const earth = simulateWhatIf(parsedThrow, whatIfValues(parsedThrow));
    const landing = earth.rows.at(-1)!;
    assert.match(cards[1]!.textContent!, new RegExp(`The run ended at Distance \\(m\\) ${landing.x.toFixed(1)}, when the stop condition fell below 0\\.`, "u"));
    assert.equal(ball.stateValue("px"), `${landing.state.px!.toFixed(1)} m`);
    assert.equal(ball.stateValue("vy"), `${landing.state.vy!.toFixed(1)} m/s`);
    assert.equal(ball.stateValue("py"), null, "a state plotted as a series is shown once, as the series");
    await act(async () => setControlValue(ball.byLabel("Inspect step"), "10"));
    assert.equal(ball.stateValue("vy"), `${earth.rows[10]!.state.vy!.toFixed(1)} m/s`);
    assert.equal(ball.seriesValue("Height"), `${earth.rows[10]!.state.py!.toFixed(1)} m`);
    await pickSelectOption(ball.byLabel("Gravity"), "Mars");
    const mars = simulateWhatIf(parsedThrow, whatIfValues(parsedThrow, { gravity: "Mars" }));
    assert.equal(ball.output("Flight time"), `${(mars.end.kind === "stopped" ? mars.end.step * 0.05 : 0).toFixed(2)} s`);
    assert.equal(ball.rows(), mars.rows.length);

    const breakEven = view(cards[2]!);
    assert.equal(breakEven.output("Break-even units"), "500");
    await act(async () => breakEven.byLabel("Add 2 per unit for shipping").click());
    assert.equal(breakEven.output("Break-even units"), "625");
    await act(async () => setControlValue(breakEven.byLabel("Price per unit"), "17"));
    assert.equal(breakEven.output("Break-even units"), "Unavailable for these values");
    assert.ok(breakEven.image(), "the chart still draws");

    const halting = JSON.stringify({
      id: "boom",
      type: "whatif",
      title: "Runaway growth",
      inputs: [{ id: "a", kind: "range", label: "Start", value: 2, min: 1, max: 9, step: 1 }],
      steps: 360,
      state: [{ id: "v", label: "Value", initial: "a", next: ["mul", "v", 10] }],
      series: [{ label: "Value", expression: "v" }],
      outputs: [{ label: "Final", expression: "v" }],
    });
    await act(async () => root.render(<InteractiveAnswerBlock source={halting} streaming={false} scopeKey="halt" />));
    const status = container.querySelector('[data-whatif-end="halted"]')!;
    assert.match(status.textContent!, /^Value is not a finite number at step 3\d\d, so the run stops there\.$/u);
    assert.equal(view(container).output("Final"), "Unavailable for these values");
    assert.ok(view(container).image(), "the rows before the halt are still drawn");
  } finally {
    await act(async () => root.unmount());
  }
});

test("what-if values survive streaming, completion and collapse, isolate by scope, and need assistant scope", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = (text: string, streaming: boolean, scope = { workspaceKey: "remote:ssh:one:/same", taskId: "task-one", responseKey: "row-1" }) =>
    act(async () =>
      root.render(
        <OrvletIntlProvider initialLocale="en-US">
          <InteractiveAnswerStateProvider scopeKey="remote:one:task:epoch">
            <HtmlWidgetScopeContext.Provider value={scope}>
              <MessageResponse streaming={streaming}>{text}</MessageResponse>
            </HtmlWidgetScopeContext.Provider>
          </InteractiveAnswerStateProvider>
        </OrvletIntlProvider>,
      ),
    );
  try {
    await render(`Here is how savings grow.\n\n\`\`\`orvlet-ui\n${savingsLine}\n{"id":`, true);
    let ui = view(container);
    assert.ok(container.querySelector('[data-answer-component="whatif"]'), "a complete record shows while streaming");
    assert.match(container.textContent!, /Building the next part/u);
    await act(async () => setControlValue(ui.byLabel("Years"), "15"));
    const fifteen = dollars(closedBalance(1000, 1200, 5, 15));
    assert.equal(ui.output("Final balance"), fifteen);
    await render(`Here is how savings grow.\n\n\`\`\`orvlet-ui\n${source}\`\`\`\n\nAll three are illustrations.`, false);
    ui = view(container);
    assert.match(container.textContent!, /All three are illustrations/u);
    assert.equal(container.querySelectorAll('[data-answer-component="whatif"]').length, 3);
    assert.equal(ui.byLabel("Years").value, "15", "completion keeps the input");
    assert.equal(ui.output("Final balance"), fifteen);
    assert.equal(ui.inspected(), "Year 15");
    await act(async () => [...container.querySelectorAll("button")].find((entry) => entry.textContent === "Collapse")!.click());
    assert.equal(container.querySelector("[data-whatif-chart]"), null);
    await act(async () => [...container.querySelectorAll("button")].find((entry) => entry.textContent?.includes("Open interactive"))!.click());
    ui = view(container);
    assert.equal(ui.byLabel("Years").value, "15", "collapse keeps the input");
    assert.equal(ui.output("Final balance"), fifteen);

    await render(`Savings.\n\n\`\`\`orvlet-ui\n${savingsLine}\n\`\`\``, false, { workspaceKey: "remote:ssh:two:/same", taskId: "task-one", responseKey: "row-1" });
    assert.equal(view(container).byLabel("Years").value, "10", "another workspace identity with the same path starts fresh");
    await render(`Savings.\n\n\`\`\`orvlet-ui\n${savingsLine}\n\`\`\``, false, { workspaceKey: "remote:ssh:one:/same", taskId: "task-one", responseKey: "row-2" });
    assert.equal(view(container).byLabel("Years").value, "10", "another answer row starts fresh");

    await act(async () =>
      root.render(
        <OrvletIntlProvider initialLocale="en-US">
          <CodeBlock language="orvlet-ui" code={source} enableSyntaxHighlighting={false} />
        </OrvletIntlProvider>,
      ),
    );
    assert.equal(container.querySelector('[data-testid="interactive-answer"]'), null);
    assert.equal(container.querySelector("input,select"), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("the Full guidance and the skill describe whatif with examples that parse and run to completion", () => {
  const full = promptTemplateDefault("desktop_context");
  assert.match(full, /\bwhatif: inputs/u);
  assert.match(full, /The name t is reserved/u);
  const examples = [...full.matchAll(/Example: (\{.*\})$/gmu)].map((match) => parseInteractiveAnswer(match[1]!));
  for (const parsed of examples) assert.deepEqual(parsed.errors, []);
  const fromGuidance = examples.flatMap((parsed) => parsed.components).filter((component): component is WhatIfComponent => component.type === "whatif");
  assert.equal(fromGuidance.length, 1);
  const skill = readFileSync(
    new URL("../../../apps/orvlet-cli/packages/orvlet-guide-plugin/skills/data-visualization/SKILL.md", import.meta.url),
    "utf8",
  );
  assert.match(skill, /`whatif`/u);
  const blocks = [...skill.matchAll(/```orvlet-ui\n([\s\S]*?)```/gu)].map((match) => parseInteractiveAnswer(match[1]!));
  for (const parsed of blocks) assert.deepEqual(parsed.errors, []);
  const fromSkill = blocks.flatMap((parsed) => parsed.components).filter((component): component is WhatIfComponent => component.type === "whatif");
  assert.equal(fromSkill.length, 3);
  for (const component of [...fromGuidance, ...fromSkill]) {
    const run = simulateWhatIf(component, whatIfValues(component));
    assert.notEqual(run.end.kind, "halted", component.id);
    assert.ok(run.outputs.every((line) => line.available), component.id);
    assert.ok(whatIfChartSpec(component, run), component.id);
  }
});

test("the corpus (version 2 on) accepts a what-if card for the mortgage case and treats unfenced records of every type as misplaced", () => {
  // Version 3 (row 1464) added content checks: the card must show the payment and follow all three inputs.
  // Version 6 added lesson, flashcards, products, places, career and plan to the unfenced rejection.
  // Version 7 scores repaired json fences and AnswerCard calls as the cards they show.
  // Version 8 adds tool records (specs/answer-tools.md) to the unfenced rejection.
  assert.equal(INTERACTIVE_ANSWER_QUALIFICATION_VERSION, 8);
  const mortgage = INTERACTIVE_ANSWER_QUALIFICATION_CASES.find((entry) => entry.id === "select-mortgage")!;
  assert.deepEqual(mortgage.expect.kind === "native" ? mortgage.expect.types : [], ["calculator", "whatif"]);
  const changed = INTERACTIVE_ANSWER_QUALIFICATION_CASES.filter(
    (entry) => entry.expect.kind === "native" && entry.expect.types.includes("whatif"),
  );
  assert.deepEqual(changed.map((entry) => entry.id), ["select-mortgage"], "no other case changes");
  const card = JSON.stringify({
    id: "mortgage",
    type: "whatif",
    title: "Mortgage balance",
    summary: "Monthly payments; principal and interest only.",
    inputs: [
      { id: "amount", label: "Loan amount", value: 350000, min: 1000, max: 2000000, step: 1000 },
      { id: "rate", label: "Rate (%)", value: 6.5, min: 0.5, max: 15, step: 0.05 },
      { id: "years", label: "Term (years)", value: 30, min: 5, max: 40, step: 1 },
    ],
    steps: 30,
    state: [
      {
        id: "balance",
        label: "Balance",
        initial: "amount",
        next: ["max", 0, ["sub", "balance", ["div", "amount", "years"]]],
      },
    ],
    x: { label: "Year" },
    series: [{ label: "Balance", expression: "balance" }],
    outputs: [
      {
        label: "Monthly payment",
        expression: ["div", ["mul", "amount", ["div", "rate", 1200]], ["sub", 1, ["pow", ["add", 1, ["div", "rate", 1200]], ["mul", -12, "years"]]]],
        prefix: "$",
        precision: 2,
      },
      { label: "Starting balance", expression: "amount", prefix: "$", precision: 0 },
    ],
  });
  const answer = `The payment is about $2,212 a month at 6.5%. Move the inputs to compare.\n\n\`\`\`orvlet-ui\n${card}\n\`\`\``;
  const score = scoreQualificationAnswer(mortgage, [answer]);
  assert.deepEqual(score.reasons, []);
  assert.equal(score.passed, true);
  assert.deepEqual(score.types, ["whatif"]);

  assert.deepEqual([...ALL_ANSWER_TYPES].sort(), ["board", "calculator", "career", "chart", "checklist", "comparison", "diagram", "flashcards", "form", "lesson", "metrics", "places", "plan", "products", "quiz", "scene", "split", "steps", "table", "tool", "whatif"]);
  const plain = INTERACTIVE_ANSWER_QUALIFICATION_CASES.find((entry) => entry.id === "select-plain-fact")!;
  for (const type of ["whatif", "form", "checklist", "diagram", "scene", "board", "split", "lesson", "flashcards", "products", "places", "career", "plan"]) {
    const unfenced = scoreQualificationAnswer(plain, [`Canberra is the capital of Australia.\n{"id":"x","type":"${type}","title":"X"}`]);
    assert.equal(unfenced.passed, false, type);
    assert.deepEqual(unfenced.reasons, ["Component records appear outside an orvlet-ui block."]);
  }
  const components: AnswerComponent[] = parseInteractiveAnswer(card).components;
  assert.equal(components[0]?.type, "whatif");
});

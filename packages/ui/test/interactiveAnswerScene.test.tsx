// Row 1468 (specs/intelligent-answers.md, "Scene previews with color swatches").
// Run with: cd packages/ui && pnpm exec tsx --test test/interactiveAnswerScene.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { promptTemplateDefault } from "@orvlet/shared/prompt-templates";
import { parseInteractiveAnswer } from "../src/visualization/interactiveAnswer.js";
import {
  answerSceneState,
  applySceneSwatch,
  sceneLabelInk,
  type SceneComponent,
} from "../src/visualization/interactiveAnswerSceneModel.js";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";

const source = readFileSync(new URL("../../../tests/fixtures/interactive-answer-scene.jsonl", import.meta.url), "utf8").trim();
const raw = JSON.parse(source) as Record<string, unknown> & { regions: Array<Record<string, unknown>>; swatches: Array<Record<string, unknown>> };
const scene = parseInteractiveAnswer(source).components[0] as SceneComponent;
const ORIGINAL = { sky: "#DCEBF5", walls: "#E8E2D0", roof: "#6B4F3A", door: "#3B5B7A", glass: "#A9C7DE" };

test("scene records validate shapes, hex colors, references and fixed regions; anything executable or remote is refused", () => {
  assert.equal(scene.type, "scene");
  assert.equal(scene.swatches[0]!.color, "#9CAF88", "hex colors are normalized to upper case");
  const region = (change: object) => ({ ...raw, regions: [{ ...raw.regions[1], ...change }] });
  const cases: Array<[unknown, RegExp]> = [
    [{ ...raw, html: "<svg onload=alert(1)>" }, /unexpected "html"/u],
    [region({ image: "https://example.com/wall.png" }), /unexpected "image"/u],
    [region({ style: "fill:url(https://x)" }), /unexpected "style"/u],
    [region({ color: "red" }), /regions.0.color/u],
    [region({ color: "url(#a)" }), /regions.0.color/u],
    [{ ...raw, swatches: [{ id: "a", label: "A", color: "#12345" }, raw.swatches[1]] }, /swatches.0.color/u],
    [{ ...raw, swatches: [raw.swatches[0]] }, /at swatches/u],
    [{ ...raw, swatches: [raw.swatches[0], raw.swatches[0]] }, /Duplicate swatch ID/u],
    [{ ...raw, regions: [raw.regions[1], raw.regions[1]] }, /Duplicate region ID/u],
    [{ ...raw, regions: [raw.regions[0]] }, /At least one region must be recolorable/u],
    [region({ shape: { kind: "path", d: "M0 0" } }), /shape.kind/u],
    [region({ shape: { kind: "rect", x: 7, y: 8, width: 40, height: 40 } }), /8-unit inset/u],
    [region({ shape: { kind: "polygon", points: [[10, 10], [20, 10], [30, 10]] } }), /needs an area/u],
    [region({ shape: { kind: "polygon", points: [[10, 10], [20, 20]] } }), /shape.points/u],
    [{ ...raw, regions: Array.from({ length: 25 }, (_, i) => ({ ...raw.regions[1], id: `r${i}` })) }, /at regions/u],
  ];
  for (const [record, error] of cases) {
    const parsed = parseInteractiveAnswer(JSON.stringify(record));
    assert.equal(parsed.components.length, 0, JSON.stringify(record).slice(0, 120));
    assert.match(parsed.errors[0]!, error);
  }
});

test("a swatch recolors only its target; the whole scene recolors every recolorable region and leaves fixed parts alone", () => {
  const fills = (state: Parameters<typeof answerSceneState>[1]) => Object.fromEntries(answerSceneState(scene, state).fills);
  assert.deepEqual(fills(undefined), ORIGINAL);
  assert.equal(answerSceneState(scene).target, "*", "the whole scene is the default target");

  let state = applySceneSwatch(scene, { target: "walls" }, "sage");
  assert.deepEqual(fills(state), { ...ORIGINAL, walls: "#9CAF88" });
  assert.equal(answerSceneState(scene, state).announcement, "Walls: Sage (#9CAF88)");
  assert.equal(answerSceneState(scene, state).selectedSwatch, "sage");

  state = applySceneSwatch(scene, { ...state, target: "*" }, "navy");
  assert.deepEqual(fills(state), { ...ORIGINAL, walls: "#1F2A44", roof: "#1F2A44", door: "#1F2A44" });
  assert.equal(answerSceneState(scene, state).announcement, "Whole scene: Navy (#1F2A44)");

  state = applySceneSwatch(scene, { ...state, target: "door" }, "cream");
  assert.deepEqual(fills(state), { ...ORIGINAL, walls: "#1F2A44", roof: "#1F2A44", door: "#F3EBD3" });
  assert.equal(answerSceneState(scene, { ...state, target: "*" }).selectedSwatch, null, "mixed colors select no swatch");

  // Stored choices are re-validated: fixed regions, unknown regions and unknown swatches are ignored.
  const hostile = { target: "glass", colors: { glass: "navy", sky: "navy", walls: "missing", ghost: "sage" } };
  assert.deepEqual(fills(hostile), ORIGINAL);
  assert.equal(answerSceneState(scene, hostile).target, "*");
  assert.deepEqual(applySceneSwatch(scene, { target: "walls" }, "missing"), { target: "walls" });
});

test("marker text stays readable on light and dark fills", () => {
  assert.equal(sceneLabelInk("#F3EBD3"), "#111111");
  assert.equal(sceneLabelInk("#1F2A44"), "#FFFFFF");
  assert.equal(sceneLabelInk("#FFFFFF"), "#111111");
  assert.equal(sceneLabelInk("#000000"), "#FFFFFF");
});

const fillOf = (container: HTMLElement, region: string) =>
  container.querySelector(`[data-scene-region="${region}"]`)!.getAttribute("data-scene-fill");
const allFills = (container: HTMLElement) =>
  Object.fromEntries(Object.keys(ORIGINAL).map((region) => [region, fillOf(container, region)]));
const swatch = (container: HTMLElement, id: string) =>
  container.querySelector<HTMLButtonElement>(`[data-scene-swatch="${id}"]`)!;
/** Chooses a target through the accessible Select (row 3490): open the trigger, then pick the item. */
async function chooseTarget(container: HTMLElement, value: string) {
  const labels: Record<string, string> = { "*": "Whole scene", walls: "Walls", roof: "Roof", door: "Front door" };
  const trigger = container.querySelector('[data-slot="select-trigger"]') as HTMLElement;
  assert.ok(trigger, "target select trigger present");
  await act(async () => trigger.click());
  const item = [...testDom.window.document.body.querySelectorAll('[data-slot="select-item"]')].find((entry) => entry.textContent === labels[value]);
  assert.ok(item, labels[value]);
  await act(async () => (item as HTMLElement).click());
}

test("the card previews targeted and whole-scene swatches, announces the color, resets, and makes no request", async () => {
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
    assert.deepEqual(allFills(container), ORIGINAL);
    assert.equal(container.querySelectorAll("image, foreignObject, script, a").length, 0, "no remote or executable content");
    const trigger = container.querySelector('[data-slot="select-trigger"]') as HTMLElement;
    await act(async () => trigger.click());
    const options = [...testDom.window.document.body.querySelectorAll('[data-slot="select-item"]')].map((option) => option.textContent);
    assert.deepEqual(options, ["Whole scene", "Walls", "Roof", "Front door"], "fixed regions are never targets");
    await act(async () => (testDom.window.document.body.querySelector('[data-slot="select-item"]') as HTMLElement).click());
    assert.match(swatch(container, "sage").textContent!, /Sage#9CAF88/u, "each swatch shows its name and hex value");

    await chooseTarget(container, "walls");
    assert.equal(container.querySelector('[data-scene-region="walls"]')!.getAttribute("data-scene-targeted"), "true");
    assert.equal(container.querySelector('[data-scene-region="roof"]')!.getAttribute("data-scene-targeted"), "false");
    await act(async () => swatch(container, "sage").click());
    assert.deepEqual(allFills(container), { ...ORIGINAL, walls: "#9CAF88" });
    assert.equal(swatch(container, "sage").getAttribute("aria-pressed"), "true");
    assert.equal(swatch(container, "navy").getAttribute("aria-pressed"), "false");
    const status = container.querySelector("[data-scene-announcement]")!;
    assert.equal(status.getAttribute("role"), "status");
    assert.equal(status.getAttribute("aria-live"), "polite");
    assert.equal(status.textContent, "Walls: Sage (#9CAF88)");
    assert.match(container.querySelector('[data-scene-current="walls"]')!.textContent!, /2\. Walls: Sage \(#9CAF88\)/u);

    await chooseTarget(container, "*");
    assert.equal(status.textContent, "", "changing the target does not repeat an old announcement");
    await act(async () => swatch(container, "terracotta").click());
    assert.deepEqual(allFills(container), { ...ORIGINAL, walls: "#C46A4A", roof: "#C46A4A", door: "#C46A4A" });
    assert.equal(status.textContent, "Whole scene: Terracotta (#C46A4A)");

    await chooseTarget(container, "door");
    await act(async () => swatch(container, "navy").click());
    assert.deepEqual(allFills(container), { ...ORIGINAL, walls: "#C46A4A", roof: "#C46A4A", door: "#1F2A44" });
    assert.match(container.querySelector("svg[role=\"img\"]")!.getAttribute("aria-label")!, /Front door Navy/u);

    const reset = [...container.querySelectorAll("button")].find((button) => button.textContent === "Reset colors")!;
    await act(async () => reset.click());
    assert.deepEqual(allFills(container), ORIGINAL);
    assert.equal(container.querySelector('[data-slot="select-trigger"]')!.textContent, "Whole scene");
    assert.equal(status.textContent, "");
    assert.equal(requests, 0);
    assert.equal(container.querySelector("form"), null);
  } finally {
    globalThis.fetch = previousFetch;
    await act(async () => root.unmount());
  }
});

test("scene choices survive completion, collapse and history remount, and are isolated by scope", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = async (scope: string, options: { streaming?: boolean; collapsed?: boolean; remount?: string } = {}) =>
    act(async () =>
      root.render(
        <InteractiveAnswerStateProvider scopeKey={scope}>
          <InteractiveAnswerBlock key={options.remount ?? "live"} source={source} scopeKey={`${scope}:row`}
            streaming={options.streaming ?? true} collapsedByDefault={options.collapsed ?? false} />
        </InteractiveAnswerStateProvider>,
      ),
    );
  try {
    await render("remote-a:w:t");
    await chooseTarget(container, "roof");
    await act(async () => swatch(container, "navy").click());
    await render("remote-a:w:t", { streaming: false });
    assert.equal(fillOf(container, "roof"), "#1F2A44");
    await render("remote-a:w:t", { collapsed: true });
    assert.equal(container.querySelector("[data-scene-region]"), null);
    await render("remote-a:w:t", { streaming: false, remount: "history" });
    assert.equal(fillOf(container, "roof"), "#1F2A44");
    assert.equal(container.querySelector('[data-slot="select-trigger"]')!.textContent, "Roof");
    await render("remote-b:w:t", { streaming: false });
    assert.equal(fillOf(container, "roof"), ORIGINAL.roof, "another workspace identity starts from the defaults");
  } finally {
    await act(async () => root.unmount());
  }
});

test("Full guidance documents scene with a parsed example; Compact adds no scene text", () => {
  const full = promptTemplateDefault("desktop_context");
  const examples = [...full.matchAll(/Example: (\{.*\})$/gmu)].map((match) => parseInteractiveAnswer(match[1]!));
  for (const parsed of examples) assert.deepEqual(parsed.errors, []);
  assert.ok(examples.some((parsed) => parsed.components[0]?.type === "scene"));
  assert.equal(promptTemplateDefault("compact_desktop_context").length, 2_344, "Compact adds only the what-if lines (row 1471)");
});

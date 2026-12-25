import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { promptTemplateDefault } from "@orvlet/shared/prompt-templates";
import { parseInteractiveAnswer, type AnswerComponent } from "../src/visualization/interactiveAnswer.js";
import {
  answerDiagramAdjacentStage,
  answerDiagramPartPosition,
  answerDiagramStageLesson,
  answerDiagramStagePosition,
  answerDiagramState,
  type DiagramComponent,
} from "../src/visualization/interactiveAnswerDiagramModel.js";
import { answerInteractionKey } from "../src/visualization/interactiveAnswerIdentity.js";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";

const diagram: DiagramComponent = {
  id: "pump", type: "diagram", title: "Piston pump", summary: "A simplified illustration.",
  parts: [
    { id: "body", label: "Cylinder", description: "Holds the fluid.", shape: { kind: "rect", x: 180, y: 100, width: 280, height: 160 } },
    { id: "piston", label: "Piston", description: "Changes the chamber volume.", shape: { kind: "rect", x: 200, y: 120, width: 50, height: 120 }, offset: { x: -120, y: 0 } },
    { id: "outlet", label: "Outlet", description: "Fluid leaves here.", shape: { kind: "line", x1: 460, y1: 180, x2: 560, y2: 180 }, offset: { x: 40, y: 0 } },
    { id: "valve", label: "Valve", description: "A simplified valve symbol.", shape: { kind: "ellipse", x: 500, y: 160, width: 40, height: 40 } },
  ],
  stages: [
    { id: "fill", label: "Fill", text: "The piston draws fluid in.", parts: ["body", "piston"] },
    { id: "push", label: "Push", text: "The piston pushes fluid through the outlet.", parts: ["piston", "outlet"] },
  ],
};
const source = JSON.stringify(diagram);
const calculator: AnswerComponent = {
  id: "tip", type: "calculator", title: "Tip", inputs: [{ id: "bill", label: "Bill", value: 50, min: 0, max: 999 }],
  outputs: [{ label: "Tip", expression: ["mul", "bill", 0.2] }],
};

test("diagram validates native shapes, stage references, dimensions and separated bounds; unknown executable content fails closed", () => {
  assert.deepEqual(parseInteractiveAnswer(source).errors, []);
  const part = (change: object) => ({ ...diagram, parts: [{ ...diagram.parts[0], ...change }] });
  const shape = (value: object) => ({ ...part({ shape: value }), stages: undefined });
  const cases: Array<[unknown, RegExp]> = [
    [{ ...diagram, html: "<svg onload=alert(1)>" }, /unexpected "html"/u],
    [{ ...diagram, onChange: "fetch('/send')" }, /unexpected "onChange"/u],
    [{ ...diagram, parts: [] }, /at parts/u],
    [{ ...diagram, parts: Array.from({ length: 25 }, (_, i) => ({ ...diagram.parts[0], id: `p${i}` })) }, /at parts/u],
    [{ ...diagram, parts: [...diagram.parts, diagram.parts[0]] }, /Duplicate part ID/u],
    [part({ url: "https://example.com/image.png" }), /unexpected "url"/u],
    [shape({ kind: "path", d: "M0 0" }), /shape.kind/u],
    [shape({ kind: "rect", x: 8, y: 8, width: 0, height: 40 }), /shape.width/u],
    [shape({ kind: "ellipse", x: 600, y: 8, width: 50, height: 40 }), /8-unit inset/u],
    [shape({ kind: "rect", x: 7, y: 8, width: 40, height: 40 }), /8-unit inset/u],
    [shape({ kind: "line", x1: 40, y1: 40, x2: 40, y2: 40 }), /distinct endpoints/u],
    [shape({ kind: "line", x1: 40, y1: 40, x2: 640, y2: 40 }), /8-unit inset/u],
    [part({ offset: { x: 160, y: 100 } }), /8-unit inset/u],
    [part({ offset: { x: 161, y: 0 } }), /offset.x/u],
    [part({ offset: { x: 0, y: -101 } }), /offset.y/u],
    [part({ offset: { x: null, y: 0 } }), /offset.x/u],
    [{ ...diagram, stages: [{ ...diagram.stages![0], parts: ["missing"] }] }, /existing, distinct parts/u],
    [{ ...diagram, stages: [{ ...diagram.stages![0], parts: ["body", "body"] }] }, /existing, distinct parts/u],
    [{ ...diagram, stages: [diagram.stages![0], diagram.stages![0]] }, /Duplicate stage ID/u],
    [{ ...diagram, stages: [{ ...diagram.stages![0], text: "x".repeat(2_001) }] }, /stages.0.text/u],
    [{ ...diagram, stages: Array.from({ length: 13 }, (_, i) => ({ ...diagram.stages![0], id: `s${i}` })) }, /at stages/u],
  ];
  for (const [record, error] of cases) {
    const parsed = parseInteractiveAnswer(JSON.stringify(record));
    assert.equal(parsed.components.length, 0, JSON.stringify(record));
    assert.match(parsed.errors[0]!, error);
  }
  const pending = parseInteractiveAnswer(`${source}\n{"id":"next","type":"diagram"`, true);
  assert.equal(pending.components.length, 1);
  assert.equal(pending.pending, true);
  assert.deepEqual(pending.errors, []);
});

test("diagram state is bounded and definition-checked, and separation positions interpolate locally", () => {
  assert.equal(answerDiagramState(diagram).selectedPart.id, "body");
  const state = answerDiagramState(diagram, { stage: "push", selectedPart: "unknown", separation: 200 });
  assert.equal(state.stage?.id, "push");
  assert.equal(state.selectedPart.id, "piston");
  assert.equal(state.separation, 100);
  assert.equal(answerDiagramState(diagram, { stage: "unknown", separation: NaN }).separation, 0);
  assert.equal(answerDiagramState(diagram, { separation: -20 }).separation, 0);
  const staticDiagram = { ...diagram, stages: undefined, parts: [diagram.parts[0]!] };
  assert.equal(answerDiagramState(staticDiagram, { separation: 100 }).separable, false);
  assert.equal(answerDiagramState(staticDiagram, { separation: 100 }).separation, 0);
  assert.deepEqual(answerDiagramPartPosition(diagram.parts[1]!, 50), { x: -60, y: 0, centerX: 225, centerY: 180 });
});

test("interaction identity ignores only outer presentation, preserves scope, and resets for changed interactive definitions", () => {
  const key = answerInteractionKey("remote-a:workspace:task:row", diagram);
  assert.equal(answerInteractionKey("remote-a:workspace:task:row", { ...diagram, title: "Refined", summary: "More context" }), key);
  assert.notEqual(answerInteractionKey("remote-b:workspace:task:row", diagram), key);
  assert.notEqual(answerInteractionKey("remote-a:workspace:task:row-2", diagram), key);
  assert.notEqual(answerInteractionKey("remote-a:workspace:task:row", { ...diagram, parts: diagram.parts.slice(1) }), key);
  assert.notEqual(answerInteractionKey("remote-a:workspace:task:row", { ...diagram, stages: undefined }), key);
});

function findButton(container: HTMLElement, label: string) {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent === label);
  assert.ok(button, label);
  return button;
}
/** Chooses a stage through the accessible Select (row 3490): open the trigger, then pick the item. */
async function chooseStage(container: HTMLElement, label: string) {
  const trigger = container.querySelector('[data-slot="select-trigger"]') as HTMLElement;
  assert.ok(trigger, "stage select trigger present");
  await act(async () => trigger.click());
  const item = [...testDom.window.document.body.querySelectorAll('[data-slot="select-item"]')].find((entry) => entry.textContent === label);
  assert.ok(item, label);
  await act(async () => (item as HTMLElement).click());
}
async function changeInput(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("inline diagram supports pointer and keyboard parts, linked stages, separation and reset without network requests", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const previousFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error("Unexpected request"); };
  try {
    await act(async () => root.render(<InteractiveAnswerBlock source={source} streaming={false} scopeKey="workspace:task:row" />));
    assert.equal(container.querySelectorAll("rect").length, 2);
    assert.equal(container.querySelectorAll("ellipse").length, 1);
    assert.equal(container.querySelector('[data-diagram-detail]')?.getAttribute("data-diagram-detail"), "body");
    await act(async () => container.querySelector('[data-diagram-part="outlet"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    assert.equal(container.querySelector('[data-diagram-detail]')?.textContent, "OutletFluid leaves here.");
    const piston = container.querySelector('[data-diagram-part="piston"]')!;
    await act(async () => piston.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })));
    assert.equal(piston.getAttribute("aria-pressed"), "true");
    await chooseStage(container, "2. Push");
    assert.equal(container.querySelector('[data-diagram-stage]')?.textContent, diagram.stages![1]!.text);
    assert.equal(container.querySelector('[data-diagram-part="body"]')!.getAttribute("data-stage-highlight"), "false");
    assert.equal(container.querySelector('[data-diagram-part="outlet"]')!.getAttribute("data-stage-highlight"), "true");
    await act(async () => findButton(container, "Separated").click());
    assert.equal(piston.getAttribute("transform"), "translate(-120 0)");
    await changeInput(container.querySelector('input[type="range"]')!, "25");
    assert.equal(piston.getAttribute("transform"), "translate(-30 0)");
    await act(async () => findButton(container, "Assembled").click());
    assert.equal(piston.getAttribute("transform"), "translate(0 0)");
    await act(async () => findButton(container, "4. Valve").click());
    assert.equal(container.querySelector('[data-diagram-detail]')?.getAttribute("data-diagram-detail"), "valve");
    await act(async () => findButton(container, "Reset diagram").click());
    assert.equal(container.querySelector('[data-slot="select-trigger"]')?.textContent, "1. Fill");
    assert.equal(container.querySelector('[data-diagram-detail]')?.getAttribute("data-diagram-detail"), "body");
    assert.equal(requests, 0);
  } finally { globalThis.fetch = previousFetch; await act(async () => root.unmount()); }
});

test("stage navigation moves backward and forward without wrapping, selects each stage's first part and shows progress", async () => {
  const three: DiagramComponent = { ...diagram, stages: [...diagram.stages!, { id: "reset", label: "Reset", text: "The valve closes.", parts: ["valve"] }] };
  assert.equal(answerDiagramAdjacentStage(three, "fill", 1)?.id, "push");
  assert.equal(answerDiagramAdjacentStage(three, "fill", -1)?.id, "fill");
  assert.equal(answerDiagramAdjacentStage(three, "reset", 1)?.id, "reset");
  assert.equal(answerDiagramAdjacentStage(three, "unknown", 1)?.id, "push");
  assert.equal(answerDiagramAdjacentStage({ ...diagram, stages: undefined }, "fill", 1), undefined);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<InteractiveAnswerBlock source={JSON.stringify(three)} streaming={false} scopeKey="workspace:task:stages" />));
    const progress = () => container.querySelector("[data-diagram-progress]")?.textContent;
    const previous = () => [...container.querySelectorAll("button")].find((entry) => entry.getAttribute("aria-label") === "Previous stage")!;
    const next = () => [...container.querySelectorAll("button")].find((entry) => entry.getAttribute("aria-label") === "Next stage")!;
    assert.equal(progress(), "Stage 1 of 3");
    assert.equal(previous().disabled, true);
    await act(async () => next().click());
    assert.equal(progress(), "Stage 2 of 3");
    assert.equal(container.querySelector('[data-diagram-detail]')?.getAttribute("data-diagram-detail"), "piston");
    assert.equal(container.querySelector('[data-diagram-part="outlet"]')!.getAttribute("data-stage-highlight"), "true");
    await act(async () => next().click());
    assert.equal(progress(), "Stage 3 of 3");
    assert.equal(next().disabled, true);
    assert.equal(container.querySelector('[data-diagram-detail]')?.getAttribute("data-diagram-detail"), "valve");
    await act(async () => previous().click());
    await act(async () => previous().click());
    assert.equal(progress(), "Stage 1 of 3");
    assert.equal(container.querySelector('[data-diagram-detail]')?.getAttribute("data-diagram-detail"), "body");
  } finally { await act(async () => root.unmount()); }
});

const lessonDiagram: DiagramComponent = {
  ...diagram,
  id: "pump-lesson",
  stages: [
    { id: "fill", label: "Fill", text: "The piston draws fluid in.", parts: ["body", "piston"], caption: "Intake stroke", hint: "Watch the chamber volume grow." },
    { id: "push", label: "Push", text: "The piston pushes fluid through the outlet.", parts: ["piston", "outlet"], caption: "Delivery stroke", hint: "The outlet opens only under pressure." },
    { id: "rest", label: "Rest", text: "The valve closes.", parts: ["valve"], caption: "   ", hint: "" },
  ],
};
const progressOf = (container: HTMLElement) => container.querySelector("[data-diagram-progress]")?.textContent;
const captionOf = (container: HTMLElement) => container.querySelector("[data-diagram-caption]");
const hintOf = (container: HTMLElement) => container.querySelector("[data-diagram-hint]");
const navButton = (container: HTMLElement, label: "Previous stage" | "Next stage") =>
  [...container.querySelectorAll("button")].find((entry) => entry.getAttribute("aria-label") === label)!;

test("lesson stages carry optional captions and hints independent of parts; malformed lesson fields fail closed", async () => {
  assert.deepEqual(parseInteractiveAnswer(JSON.stringify(lessonDiagram)).errors, []);
  const stage = (change: object) => ({ ...lessonDiagram, stages: [{ ...lessonDiagram.stages![0], ...change }] });
  const cases: Array<[unknown, RegExp]> = [
    [stage({ caption: "x".repeat(201) }), /stages.0.caption/u],
    [stage({ hint: "x".repeat(401) }), /stages.0.hint/u],
    [stage({ hint: 42 }), /stages.0.hint/u],
    [stage({ caption: ["Intake"] }), /stages.0.caption/u],
    [stage({ illustration: "https://example.com/a.png" }), /unexpected "illustration"/u],
    [stage({ onEnter: "fetch('/x')" }), /unexpected "onEnter"/u],
  ];
  for (const [record, error] of cases) {
    const parsed = parseInteractiveAnswer(JSON.stringify(record));
    assert.equal(parsed.components.length, 0, JSON.stringify(record));
    assert.match(parsed.errors[0]!, error);
  }
  assert.deepEqual(answerDiagramStageLesson(lessonDiagram.stages![2]!), { caption: undefined, hint: undefined });
  assert.deepEqual(answerDiagramStageLesson(lessonDiagram.stages![0]!), { caption: "Intake stroke", hint: "Watch the chamber volume grow." });

  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const previousFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error("Unexpected request"); };
  try {
    await act(async () => root.render(<InteractiveAnswerBlock source={JSON.stringify(lessonDiagram)} streaming={false} scopeKey="workspace:task:lesson" />));
    assert.equal(progressOf(container), "Stage 1 of 3");
    assert.equal(captionOf(container)?.textContent, "Intake stroke");
    assert.equal(captionOf(container)?.getAttribute("data-diagram-caption"), "fill");
    assert.equal(hintOf(container)?.textContent, "Hint: Watch the chamber volume grow.");
    assert.equal(container.querySelector("figcaption")?.textContent, "Intake strokeSchematic · not to scale");
    // Selecting another part keeps the stage, its caption and its hint: lesson text is not part detail.
    await act(async () => container.querySelector('[data-diagram-part="valve"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    assert.equal(container.querySelector("[data-diagram-detail]")?.getAttribute("data-diagram-detail"), "valve");
    assert.equal(captionOf(container)?.textContent, "Intake stroke");
    assert.equal(hintOf(container)?.textContent, "Hint: Watch the chamber volume grow.");
    assert.equal(container.querySelector('[data-diagram-part="body"]')!.getAttribute("data-stage-highlight"), "true");
    await act(async () => navButton(container, "Next stage").click());
    assert.equal(progressOf(container), "Stage 2 of 3");
    assert.equal(captionOf(container)?.textContent, "Delivery stroke");
    assert.equal(hintOf(container)?.textContent, "Hint: The outlet opens only under pressure.");
    assert.equal(container.querySelector("[data-diagram-stage]")?.textContent, lessonDiagram.stages![1]!.text);
    assert.equal(container.querySelector('[data-diagram-part="outlet"]')!.getAttribute("data-stage-highlight"), "true");
    assert.equal(container.querySelector('[data-diagram-part="body"]')!.getAttribute("data-stage-highlight"), "false");
    await act(async () => navButton(container, "Next stage").click());
    assert.equal(progressOf(container), "Stage 3 of 3");
    assert.equal(captionOf(container), null, "a blank caption renders nothing");
    assert.equal(hintOf(container), null, "an empty hint renders nothing");
    assert.equal(container.querySelector("figcaption")?.textContent, "Schematic · not to scale");
    assert.equal(navButton(container, "Next stage").disabled, true);
    assert.equal(requests, 0);
  } finally { globalThis.fetch = previousFetch; await act(async () => root.unmount()); }
});

test("Previous/Next fall back to the first stage when the stored stage disappears, and vanish when stages are removed", async () => {
  assert.deepEqual(answerDiagramStagePosition(lessonDiagram, "unknown"), { index: 0, count: 3, first: true, last: false });
  assert.deepEqual(answerDiagramStagePosition(lessonDiagram, undefined), { index: 0, count: 3, first: true, last: false });
  assert.deepEqual(answerDiagramStagePosition(lessonDiagram, "rest"), { index: 2, count: 3, first: false, last: true });
  assert.equal(answerDiagramStagePosition({ ...lessonDiagram, stages: undefined }, "fill"), undefined);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const owner = "remote-a:workspace:task";
  const render = (record: DiagramComponent, streaming = true) => act(async () => root.render(
    <InteractiveAnswerStateProvider scopeKey={owner}>
      <InteractiveAnswerBlock scopeKey={`${owner}:row`} streaming={streaming} source={JSON.stringify(record)} />
    </InteractiveAnswerStateProvider>,
  ));
  const previousFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error("Unexpected request"); };
  try {
    await render(lessonDiagram);
    await act(async () => navButton(container, "Next stage").click());
    await act(async () => navButton(container, "Next stage").click());
    assert.equal(progressOf(container), "Stage 3 of 3");
    // A changed stage list is a changed interactive definition: the stored "rest" stage no longer exists.
    // The lesson reads as its first stage, so Previous is disabled, progress has no gap and Next works.
    const shortened: DiagramComponent = { ...lessonDiagram, stages: lessonDiagram.stages!.slice(0, 2) };
    await render(shortened);
    assert.equal(progressOf(container), "Stage 1 of 2");
    assert.equal(navButton(container, "Previous stage").disabled, true);
    assert.equal(navButton(container, "Next stage").disabled, false);
    assert.equal(captionOf(container)?.textContent, "Intake stroke");
    await act(async () => navButton(container, "Next stage").click());
    assert.equal(progressOf(container), "Stage 2 of 2");
    assert.equal(navButton(container, "Next stage").disabled, true);
    assert.equal(container.querySelector("[data-diagram-detail]")?.getAttribute("data-diagram-detail"), "piston");
    // Stages removed entirely: the navigator, caption and hint go away and the schematic stays usable.
    await render({ ...lessonDiagram, stages: undefined }, false);
    assert.equal(container.querySelector("[data-diagram-progress]"), null);
    assert.equal(captionOf(container), null);
    assert.equal(hintOf(container), null);
    assert.equal(container.querySelectorAll("button").length > 0, true);
    assert.equal(container.querySelector("figcaption")?.textContent, "Schematic · not to scale");
    assert.equal(container.querySelector("[data-diagram-detail]")?.getAttribute("data-diagram-detail"), "body");
    assert.equal(requests, 0, "stage navigation and fallback never fetch");
  } finally { globalThis.fetch = previousFetch; await act(async () => root.unmount()); }
});

test("lesson stage, caption, hint and highlight survive streaming refinement, completion, collapse and virtualized remount; reset and scope change return to stage 1", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const owner = "remote-a:workspace:task";
  const render = async (options: { scope?: string; record?: DiagramComponent; streaming?: boolean; remount?: string; collapsed?: boolean; pending?: boolean } = {}) => {
    const scope = options.scope ?? owner;
    await act(async () => root.render(
      <InteractiveAnswerStateProvider scopeKey={scope}>
        <InteractiveAnswerBlock key={options.remount ?? "live"} scopeKey={`${scope}:row`} streaming={options.streaming ?? true}
          collapsedByDefault={options.collapsed ?? false}
          source={JSON.stringify(options.record ?? lessonDiagram) + (options.pending ? '\n{"id":"later"' : "")} />
      </InteractiveAnswerStateProvider>,
    ));
  };
  const expectStage2 = (label: string) => {
    assert.equal(progressOf(container), "Stage 2 of 3", label);
    assert.equal(container.querySelector('[data-slot="select-trigger"]')?.textContent, "2. Push", label);
    assert.equal(captionOf(container)?.textContent, "Delivery stroke", label);
    assert.equal(hintOf(container)?.textContent, "Hint: The outlet opens only under pressure.", label);
    assert.equal(container.querySelector('[data-diagram-part="outlet"]')!.getAttribute("data-stage-highlight"), "true", label);
    assert.equal(container.querySelector('[data-diagram-part="body"]')!.getAttribute("data-stage-highlight"), "false", label);
    assert.equal(navButton(container, "Previous stage").disabled, false, label);
    assert.equal(navButton(container, "Next stage").disabled, false, label);
  };
  try {
    await render();
    await act(async () => navButton(container, "Next stage").click());
    expectStage2("while streaming");
    const refined: DiagramComponent = { ...lessonDiagram, title: "Piston pump, refined", summary: "Added explanation" };
    await render({ record: refined, pending: true });
    expectStage2("after a presentation-only refinement with a pending record");
    await render({ record: refined, streaming: false });
    expectStage2("after completion");
    await render({ record: refined, streaming: false, collapsed: true });
    assert.equal(container.querySelector("[data-diagram-progress]"), null, "collapsed rows show no navigator");
    await render({ record: refined, streaming: false, remount: "history" });
    expectStage2("after the virtualized history remount");
    await act(async () => findButton(container, "Reset diagram").click());
    assert.equal(progressOf(container), "Stage 1 of 3");
    assert.equal(captionOf(container)?.textContent, "Intake stroke");
    assert.equal(navButton(container, "Previous stage").disabled, true);
    await act(async () => navButton(container, "Next stage").click());
    expectStage2("after an explicit reset and a new Next");
    await render({ record: refined, streaming: false, scope: "remote-b:workspace:task" });
    assert.equal(progressOf(container), "Stage 1 of 3", "another scope starts its own lesson at stage 1");
    assert.equal(captionOf(container)?.textContent, "Intake stroke");
  } finally { await act(async () => root.unmount()); }
});

test("streaming refinements retain the mounted focused input and diagram choices through completion, collapse and owner-backed remount", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const owner = "remote-a:workspace:task";
  const records = [calculator, diagram];
  const render = async (options: { scope?: string; records?: AnswerComponent[]; streaming?: boolean; remount?: string; collapsed?: boolean; pending?: boolean } = {}) => {
    const scope = options.scope ?? owner;
    await act(async () => root.render(
      <InteractiveAnswerStateProvider scopeKey={scope}>
        <InteractiveAnswerBlock key={options.remount ?? "live"} scopeKey={`${scope}:row`} streaming={options.streaming ?? true}
          collapsedByDefault={options.collapsed ?? false}
          source={(options.records ?? records).map((record) => JSON.stringify(record)).join("\n") + (options.pending ? '\n{"id":"later"' : "")} />
      </InteractiveAnswerStateProvider>,
    ));
  };
  try {
    await render();
    const input = container.querySelector<HTMLInputElement>('input[type="number"]')!;
    await changeInput(input, "200");
    await act(async () => findButton(container, "Separated").click());
    await act(async () => findButton(container, "3. Outlet").click());
    input.focus();
    const refined = records.map((record) => ({ ...record, title: `${record.title} refined`, summary: "Added explanation" }));
    await render({ records: refined, pending: true });
    assert.ok(container.querySelector('input[type="number"]') === input, "Presentation refinement must keep the input mounted");
    assert.ok(testDom.window.document.activeElement === input, "Presentation refinement must preserve input focus");
    assert.equal(input.value, "200");
    assert.equal(container.querySelector('[data-diagram-detail]')?.getAttribute("data-diagram-detail"), "outlet");
    await render({ records: refined, streaming: false });
    assert.ok(container.querySelector('input[type="number"]') === input, "Completion must keep the input mounted");
    await render({ records: refined, collapsed: true });
    assert.equal(container.querySelector('svg[aria-label$="schematic"]'), null);
    await render({ records: refined, streaming: false, remount: "history" });
    assert.equal(container.querySelector<HTMLInputElement>('input[type="number"]')!.value, "200");
    assert.equal(container.querySelector('[data-diagram-detail]')?.getAttribute("data-diagram-detail"), "outlet");
    assert.equal(container.querySelector<HTMLInputElement>('input[type="range"]')!.value, "100");
    await render({ records: refined, scope: "remote-b:workspace:task" });
    assert.equal(container.querySelector<HTMLInputElement>('input[type="number"]')!.value, "50");
    assert.equal(container.querySelector('[data-diagram-detail]')?.getAttribute("data-diagram-detail"), "body");
    await act(async () => findButton(container, "Separated").click());
    await render({ scope: "remote-b:workspace:task", records: [calculator, { ...diagram, stages: undefined }] });
    assert.equal(container.querySelector<HTMLInputElement>('input[type="range"]')!.value, "0");
  } finally { await act(async () => root.unmount()); }
});

test("Full guidance includes a valid diagram and honest local behavior; Compact adds no diagram text", () => {
  const full = promptTemplateDefault("desktop_context");
  const examples = [...full.matchAll(/Example: (\{.*\})$/gmu)].map((match) => parseInteractiveAnswer(match[1]!));
  for (const parsed of examples) assert.deepEqual(parsed.errors, []);
  assert.ok(examples.some((parsed) => parsed.components[0]?.type === "diagram"));
  assert.match(full, /No SVG source, paths, images, URLs, styles or scripts/u);
  const compact = promptTemplateDefault("compact_desktop_context");
  assert.equal(compact.length, 2_344, "Compact adds only the what-if lines (row 1471)");
  assert.doesNotMatch(compact, /diagram:/u);
});

const categorized: DiagramComponent = {
  ...diagram,
  id: "pump-categories",
  parts: diagram.parts.map((part) => ({ ...part, category: part.id === "body" || part.id === "outlet" ? "Fluid" : "Mechanics" })),
  stages: [{ id: "intake", label: "Intake", text: "Fluid enters the cylinder.", parts: ["body"] }],
};

test("category filter groups parts, stays revalidated and is optional", () => {
  assert.deepEqual(parseInteractiveAnswer(JSON.stringify(categorized)).errors, []);
  const filtered = answerDiagramState(categorized, { category: "Mechanics" });
  assert.equal(filtered.filterable, true);
  assert.deepEqual(filtered.categories, ["Fluid", "Mechanics"]);
  assert.deepEqual(filtered.visibleParts.map((part) => part.id), ["piston", "valve"]);
  assert.equal(answerDiagramState(categorized, { category: "Unknown" }).category, undefined);
  assert.equal(answerDiagramState(categorized, { category: "Unknown" }).visibleParts.length, 4);
  assert.equal(answerDiagramState(diagram, { category: "Fluid" }).filterable, false);
  assert.equal(answerDiagramState(diagram, { category: "Fluid" }).visibleParts.length, 4);
  const blankCategory = parseInteractiveAnswer(JSON.stringify({ ...categorized, parts: [{ ...categorized.parts[0], category: "" }, ...categorized.parts.slice(1)] }));
  assert.equal(blankCategory.components.length, 0);
  assert.match(blankCategory.errors[0]!, /category/u);
});

test("category filter hides non-matching parts, keeps numbering and notes stages outside the category", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<InteractiveAnswerBlock source={JSON.stringify(categorized)} streaming={false} scopeKey="workspace:task:categories" />));
    assert.equal(container.querySelectorAll("[data-diagram-part]").length, 4);
    assert.equal(container.querySelector('[role="note"]'), null);
    await act(async () => findButton(container, "Mechanics").click());
    const parts = [...container.querySelectorAll("[data-diagram-part]")].map((element) => element.getAttribute("data-diagram-part"));
    assert.deepEqual(parts, ["piston", "valve"]);
    assert.ok(container.querySelector('[role="note"]'), "A stage outside the category must say so");
    assert.equal(findButton(container, "Mechanics").getAttribute("aria-pressed"), "true");
    assert.ok(findButton(container, "4. Valve"), "Part buttons keep their definition numbers");
    await act(async () => findButton(container, "All").click());
    assert.equal(container.querySelectorAll("[data-diagram-part]").length, 4);
    await act(async () => findButton(container, "Mechanics").click());
    await act(async () => findButton(container, "Reset diagram").click());
    assert.equal(container.querySelectorAll("[data-diagram-part]").length, 4);
  } finally { await act(async () => root.unmount()); }
});

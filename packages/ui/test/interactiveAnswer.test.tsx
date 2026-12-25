import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  normalizeAppearancePreferences,
  appearancePreferencesPatchSchema,
  DEFAULT_APPEARANCE_PREFERENCES,
} from "@orvlet/shared/appearance-preferences";
import {
  parseInteractiveAnswer,
  evaluateAnswerExpression,
  answerInputValues,
  ANSWER_MAX_BYTES,
  type CalculatorComponent,
} from "../src/visualization/interactiveAnswer.js";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { createAnswerInteractionStore, InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";
import { HtmlWidgetScopeContext } from "../src/visualization/HtmlWidgetBlock.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { MessageResponse } from "../src/components/ai-elements/message.js";
import { CodeBlock } from "../src/components/ai-elements/code-block.js";

const source = readFileSync(
  new URL("../../../tests/fixtures/interactive-answer-data.jsonl", import.meta.url),
  "utf8",
);
const lines = source.trim().split("\n");
const calculator = JSON.parse(lines[0]!) as CalculatorComponent;

test("interaction state is bounded and read snapshots stay stable", () => {
  const store = createAnswerInteractionStore(2);
  const empty = store.get("missing");
  assert.equal(store.get("missing"), empty);
  store.update("one", () => ({ selected: 1 }));
  store.update("two", () => ({ selected: 2 }));
  store.update("one", (current) => ({ ...current, selected: 3 }));
  store.update("three", () => ({ selected: 4 }));
  assert.equal(store.get("two"), empty);
  assert.equal(store.get("one").selected, 3);
  assert.equal(store.get("three").selected, 4);
});

test("timeline owner preserves controls across completion remounts and collapse, isolates rows and resets on task change", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = (slot: string, owner = "remote:one:task:epoch", row = "answer-one", collapsed = false) =>
    act(async () => root.render(
      <InteractiveAnswerStateProvider scopeKey={owner}>
        <div key={slot}>
          <InteractiveAnswerBlock source={source} streaming={slot === "live"} scopeKey={row} collapsedByDefault={collapsed} />
        </div>
      </InteractiveAnswerStateProvider>,
    ));
  try {
    await render("live");
    await act(async () => {
      const field = container.querySelector<HTMLInputElement>("input")!;
      Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(field, "240");
      field.dispatchEvent(new Event("input", { bubbles: true }));
      [...container.querySelectorAll("button")].find((b) => b.textContent === "Walking")!.click();
      [...container.querySelectorAll("th button")].find((b) => b.textContent === "Score")!.click();
    });
    await render("history");
    assert.equal(container.querySelector<HTMLInputElement>("input")!.value, "240");
    assert.match(container.textContent!, /Correct/);
    assert.match(container.querySelector("tbody tr")!.textContent!, /Car/);
    await render("history", undefined, undefined, true);
    assert.equal(container.querySelector("input"), null);
    await act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Open interactive"))!.click());
    assert.equal(container.querySelector<HTMLInputElement>("input")!.value, "240");
    await render("history", undefined, "answer-two");
    assert.equal(container.querySelector<HTMLInputElement>("input")!.value, "120");
    assert.doesNotMatch(container.textContent!, /Correct/);
    await render("history", "remote:two:task:epoch");
    assert.equal(container.querySelector<HTMLInputElement>("input")!.value, "120");
    await render("history", "remote:one:task:epoch");
    assert.equal(container.querySelector<HTMLInputElement>("input")!.value, "120");
  } finally {
    await act(async () => root.unmount());
  }
});

test("all native component types validate and complete records render before the partial tail", () => {
  assert.equal(parseInteractiveAnswer(source).components.length, 7);
  assert.deepEqual(parseInteractiveAnswer(source).errors, []);
  const partial = parseInteractiveAnswer(`${lines[0]}\n{"id":"next`, true);
  assert.equal(partial.components.length, 1);
  assert.equal(partial.pending, true);
  assert.deepEqual(partial.errors, []);
  assert.equal(parseInteractiveAnswer(`${lines[0]}\n{"id":"next`, false).errors.length, 1);
  assert.equal(
    parseInteractiveAnswer(lines[0]!, true).components.length,
    1,
    "Markdown may trim the final newline",
  );
});

test("malformed records, duplicate IDs, unexpected properties and executable expressions fail closed", () => {
  for (const change of [
    { ...calculator, type: "script", code: "fetch('/private')" },
    { ...calculator, action: "Bash" },
    { ...calculator, inputs: [...calculator.inputs, calculator.inputs[0]] },
    { ...calculator, outputs: [{ label: "Bad", expression: ["eval", "bill"] }] },
    { ...calculator, outputs: [{ label: "Bad", expression: "unknownInput" }] },
    { ...calculator, inputs: [{ id: "constructor", label: "Bad", min: 0, max: 1, value: 0 }] },
    { ...calculator, inputs: [{ id: "field", label: "Bad", min: 0, max: 1, value: 2 }] },
  ])
    assert.equal(parseInteractiveAnswer(JSON.stringify(change)).components.length, 0);
  assert.equal(parseInteractiveAnswer(`${lines[0]}\n${lines[0]}`).errors.length, 1);
  assert.equal(parseInteractiveAnswer(`bad\n${lines[0]}`, true).errors.length, 1);
  assert.equal(parseInteractiveAnswer('{"type":').components.length, 0);
  assert.equal(parseInteractiveAnswer("").errors.length, 1);
});

test("rejections name the refused field path or unexpected keys, bounded and quoted", () => {
  const error = (record: unknown) => parseInteractiveAnswer(JSON.stringify(record)).errors[0] ?? "";
  assert.equal(
    error({ ...calculator, outputs: [calculator.outputs[0], { label: "Bad", expression: ["mul", "bill"] }] }),
    "Line 1 has an unsupported component or invalid fields (at outputs.1.expression: Invalid arithmetic operation, input reference or expression limit).",
  );
  assert.match(error({ ...calculator, action: "Bash", onClick: "x" }), /fields \(unexpected "action", "onClick"\)\.$/u);
  // An unexpected key inside a nested record also names that record's path.
  const steps = { id: "brew", type: "steps", title: "Brew", items: [{ title: "Heat", text: "Heat water." }] };
  assert.match(
    error({ ...steps, items: [...steps.items, { title: "Pour", text: "Pour slowly.", icon: "cup" }] }),
    /fields at items\.1 \(unexpected "icon"\)\.$/u,
  );
  assert.match(
    error({ ...calculator, inputs: [{ ...calculator.inputs[0], unit: "$" }] }),
    /fields at inputs\.0 \(unexpected "unit"\)\.$/u,
  );
  assert.match(error({ ...calculator, type: "map" }), /\(at type\)\.$/u);
  assert.match(error({ ...calculator, inputs: [{ ...calculator.inputs[0], value: -5 }] }), /at inputs\.0: A field's default must be inside its numeric range\)/u);
  assert.match(error([1, 2]), /\(not a component object\)\.$/u);
  const long = error({ ...calculator, ["a".repeat(300)]: 1, ["b".repeat(300)]: 1, ["c".repeat(300)]: 1 });
  assert.ok(long.length < 220, long);
  assert.match(long, /…\)\.$/u);
});

test("record, source, component and arithmetic budgets are enforced", () => {
  assert.match(parseInteractiveAnswer("x".repeat(ANSWER_MAX_BYTES + 1)).errors[0]!, /256 KiB/);
  assert.match(parseInteractiveAnswer("x".repeat(65 * 1024)).errors[0]!, /64 KiB/);
  const many = Array.from({ length: 33 }, (_, i) =>
    JSON.stringify({ ...calculator, id: `c${i}` }),
  ).join("\n");
  assert.equal(parseInteractiveAnswer(many).components.length, 32);
  assert.match(parseInteractiveAnswer(many).errors[0]!, /32 components/);
  let deep: unknown = 1;
  for (let i = 0; i < 14; i++) deep = ["add", deep, 1];
  assert.equal(evaluateAnswerExpression(deep, {}), null);
});

test("charts never admit remote data; table and quiz cross-field validation is strict", () => {
  const chart = JSON.parse(lines[6]!);
  chart.spec.data = { url: "https://example.com/private" };
  assert.equal(parseInteractiveAnswer(JSON.stringify(chart)).components.length, 0);
  assert.equal(
    parseInteractiveAnswer(JSON.stringify({ ...JSON.parse(lines[2]!), rows: [[1]] })).components
      .length,
    0,
  );
  assert.equal(
    parseInteractiveAnswer(JSON.stringify({ ...JSON.parse(lines[3]!), answer: 10 })).components
      .length,
    0,
  );
});

test("calculator evaluates bounded arithmetic, refuses invalid drafts and never fabricates nonfinite results", () => {
  const values = answerInputValues(calculator, {})!;
  assert.equal(evaluateAnswerExpression(calculator.outputs[0]!.expression, values), 36);
  assert.equal(
    evaluateAnswerExpression(calculator.outputs[0]!.expression, { ...values, bill: 240 }),
    72,
  );
  for (const value of ["", " ", "Infinity", "-1", "10001"])
    assert.equal(answerInputValues(calculator, { bill: value }), null);
  for (const expression of [
    ["div", 1, 0],
    ["sqrt", -1],
    ["pow", 10, 1000],
    ["add", 1],
    "missing",
    ["window", 1],
  ]) {
    assert.equal(evaluateAnswerExpression(expression, values), null);
  }
  assert.equal(evaluateAnswerExpression(["pow", 2, 10], {}), 1024);
  assert.equal(evaluateAnswerExpression(["sin", 0], {}), 0);
});

test("legacy preferences default to automatic and preserve the user's other settings", () => {
  const prefs = normalizeAppearancePreferences({ accent: "blue", transcriptWidth: "wide" });
  assert.equal(prefs.interactiveAnswers, "automatic");
  assert.equal(prefs.accent, "blue");
  assert.equal(prefs.transcriptWidth, "wide");
  assert.equal(
    normalizeAppearancePreferences({ ...prefs, interactiveAnswers: "collapsed" })
      .interactiveAnswers,
    "collapsed",
  );
  assert.equal(
    appearancePreferencesPatchSchema.safeParse({
      ...DEFAULT_APPEARANCE_PREFERENCES,
      interactiveAnswers: "bad",
    }).success,
    false,
  );
});

test("renderer preserves entered values while streaming appends, resets on scope/definition change, and escapes content", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = (text: string, scopeKey = "workspace:task", collapsedByDefault = false) =>
    act(async () =>
      root.render(
        <InteractiveAnswerBlock
          source={text}
          streaming
          scopeKey={scopeKey}
          collapsedByDefault={collapsedByDefault}
        />,
      ),
    );
  try {
    await render(lines[0]!);
    assert.equal(
      container.querySelector('[data-answer-output="Per person"]')!.textContent,
      "$36.00",
    );
    const field = container.querySelector<HTMLInputElement>('input[type="number"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        testDom.window.HTMLInputElement.prototype,
        "value",
      )!.set!.call(field, "240");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.equal(
      container.querySelector('[data-answer-output="Per person"]')!.textContent,
      "$72.00",
    );
    await render(source);
    assert.equal(
      container.querySelector("input"),
      field,
      "Appending components must not remount existing controls",
    );
    assert.equal(field.value, "240");
    const walking = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Walking",
    )!;
    await act(async () => walking.click());
    assert.match(container.textContent!, /Correct/);
    const score = [...container.querySelectorAll("th button")].find(
      (button) => button.textContent === "Score",
    )!;
    await act(async () => score.click());
    assert.match(container.querySelector("tbody tr")!.textContent!, /Car/);
    await render(source, "remote:other-task");
    assert.equal(container.querySelector<HTMLInputElement>("input")!.value, "120");
    await render(
      JSON.stringify({
        ...calculator,
        title: "Changed",
        inputs: [{ ...calculator.inputs[0], value: 200 }, ...calculator.inputs.slice(1)],
      }),
      "remote:other-task",
    );
    assert.equal(container.querySelector<HTMLInputElement>("input")!.value, "200");
    await render(source, "workspace:task", true);
    assert.equal(container.querySelector("input"), null);
    await act(async () =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent?.includes("Open interactive"))!
        .click(),
    );
    assert.ok(container.querySelector("input"));
    await render(
      JSON.stringify({
        id: "unsafe",
        type: "metrics",
        title: '<img src=x onerror="alert(1)">',
        items: [{ label: "Safe", value: "<script>bad</script>" }],
      }),
    );
    assert.equal(container.querySelector("img,script"), null);
    assert.match(container.textContent!, /<script>/);
  } finally {
    await act(async () => root.unmount());
  }
});

test("real Markdown streaming renders native cards only in assistant scope, with useful fallback", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const scope = { workspaceKey: "remote:ssh:one:/same", taskId: "task-one" };
  const render = (text: string, streaming: boolean) =>
    act(async () =>
      root.render(
        <OrvletIntlProvider locale="en-US">
          <HtmlWidgetScopeContext.Provider value={scope}>
            <MessageResponse streaming={streaming}>{text}</MessageResponse>
          </HtmlWidgetScopeContext.Provider>
        </OrvletIntlProvider>,
      ),
    );
  try {
    await render(`Here is the first part.\n\n\`\`\`orvlet-ui\n${lines[0]}\n{"id":`, true);
    assert.ok(container.querySelector('[data-answer-component="calculator"]'));
    assert.match(container.textContent!, /Building the next part/);
    await act(async () => {
      const input = container.querySelector<HTMLInputElement>("input")!;
      Object.getOwnPropertyDescriptor(
        testDom.window.HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, "240");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await render(
      `Here is the first part.\n\n\`\`\`orvlet-ui\n${lines.slice(0, 2).join("\n")}\n{"id":`,
      true,
    );
    assert.equal(
      container.querySelector<HTMLInputElement>("input")!.value,
      "240",
      "New streamed records keep local inputs",
    );
    await render(
      `Here is the first part.\n\n\`\`\`orvlet-ui\n${source}\`\`\`\n\nThe answer is complete.`,
      false,
    );
    assert.equal(container.querySelectorAll("[data-answer-component]").length, 7);
    assert.equal(
      container.querySelector<HTMLInputElement>("input")!.value,
      "240",
      "Finishing the answer keeps local inputs",
    );
    assert.match(container.textContent!, /The answer is complete/);
    await act(async () =>
      root.render(
        <OrvletIntlProvider locale="en-US">
          <CodeBlock language="orvlet-ui" code={source} enableSyntaxHighlighting={false} />
        </OrvletIntlProvider>,
      ),
    );
    assert.equal(container.querySelector('[data-testid="interactive-answer"]'), null);
    assert.equal(container.querySelector("input"), null);
  } finally {
    await act(async () => root.unmount());
  }
});

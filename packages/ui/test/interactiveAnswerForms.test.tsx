// Row 1470 (specs/intelligent-answers.md, "Forms, checklists and explicit local actions").
// Run with: cd packages/ui && pnpm exec tsx --test test/interactiveAnswerForms.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import { promptTemplateDefault } from "@orvlet/shared/prompt-templates";
import { parseInteractiveAnswer, type AnswerComponent } from "../src/visualization/interactiveAnswer.js";
import {
  ANSWER_RESULT_VALUE_MAX_CHARS,
  answerChecklistChecked,
  answerChecklistProgress,
  answerChecklistText,
  answerFormResult,
  answerFormResultText,
  answerFormValues,
  formatRangeValue,
  snapRangeValue,
  type ChecklistComponent,
  type FormComponent,
} from "../src/visualization/interactiveAnswerFormModel.js";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";
import { HtmlWidgetScopeContext } from "../src/visualization/HtmlWidgetBlock.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { MessageResponse } from "../src/components/ai-elements/message.js";
import { CodeBlock } from "../src/components/ai-elements/code-block.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { shouldIgnoreEscapeForStopGeneration } from "../src/v4/composer/escapeStop.js";

const source = readFileSync(
  new URL("../../../tests/fixtures/interactive-answer-forms.jsonl", import.meta.url),
  "utf8",
);
const [formLine, checklistLine] = source.trim().split("\n") as [string, string];
const form = JSON.parse(formLine) as FormComponent;
const checklist = JSON.parse(checklistLine) as ChecklistComponent;

function parseOne<T extends AnswerComponent>(record: unknown): T {
  const parsed = parseInteractiveAnswer(JSON.stringify(record));
  assert.deepEqual(parsed.errors, []);
  return parsed.components[0] as T;
}
const parsedForm = parseOne<FormComponent>(form);
const parsedChecklist = parseOne<ChecklistComponent>(checklist);

test("forms and checklists parse; invalid kinds, values, outputs, conditions and unexpected keys fail closed with their path", () => {
  const parsed = parseInteractiveAnswer(source);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.components.map((component) => component.type), ["form", "checklist"]);
  const field = (index: number, change: object) => ({
    ...form,
    fields: form.fields.map((entry, position) => (position === index ? { ...entry, ...change } : entry)),
  });
  const output = (index: number, change: object) => ({
    ...form,
    outputs: form.outputs.map((entry, position) => (position === index ? { ...entry, ...change } : entry)),
  });
  const items = (count: number, change: (index: number) => object = () => ({})) =>
    Array.from({ length: count }, (_, index) => ({ id: `i${index}`, label: `Item ${index}`, ...change(index) }));
  const cases: Array<[unknown, RegExp]> = [
    [{ ...form, action: "submit", url: "https://example.com/collect" }, /\(unexpected "action", "url"\)/u],
    [{ ...form, onSubmit: "fetch('/x')" }, /\(unexpected "onSubmit"\)/u],
    [field(0, { kind: "file" }), /\(at fields\.0\.kind\)/u],
    [field(3, { submitTo: "https://example.com" }), /\(unexpected "submitTo"\)/u],
    [field(0, { value: 13 }), /at fields\.0: A field's default must be inside its numeric range/u],
    [field(0, { min: 12, max: 1 }), /at fields\.0: A field's default must be inside its numeric range/u],
    [field(0, { step: 0 }), /\(at fields\.0\.step\)/u],
    [field(1, { value: "Soup" }), /at fields\.1\.value: The default must name an option/u],
    [field(1, { options: ["Pasta", "Pasta"], value: "Pasta" }), /at fields\.1\.options: Duplicate option label/u],
    [field(1, { options: ["Only"], value: "Only" }), /\(at fields\.1\.options\)/u],
    [field(1, { options: [{ label: "Pasta", number: "120" }, "Risotto"] }), /\(at fields\.1\.options\.0\)/u],
    [field(2, { value: "yes" }), /\(at fields\.2\.value\)/u],
    [field(3, { value: "x".repeat(201) }), /at fields\.3\.value: The default is longer than maxLength/u],
    [field(3, { maxLength: 501 }), /\(at fields\.3\.maxLength\)/u],
    [{ ...form, fields: [...form.fields, form.fields[0]] }, /at fields\.4\.id: Duplicate field ID/u],
    [{ ...form, fields: items(13, () => ({ kind: "toggle" })) }, /\(at fields\)/u],
    [{ ...form, outputs: Array.from({ length: 13 }, () => form.outputs[1]) }, /\(at outputs\)/u],
    [output(1, { template: "{course} for {missing}" }), /at outputs\.1\.template: A placeholder names no field/u],
    [output(1, { template: Array.from({ length: 17 }, () => "{guests}").join(" ") }), /at most 16 placeholders/u],
    [output(1, { expression: ["mul", "guests", 2] }), /at outputs\.1: An output needs exactly one of template or expression/u],
    [{ ...form, outputs: [{ label: "Nothing" }] }, /at outputs\.0: An output needs exactly one/u],
    [output(0, { expression: ["mul", "guests", "note"] }), /at outputs\.0\.expression: Invalid arithmetic/u],
    [field(1, { options: ["Pasta", "Risotto"] }), /at outputs\.0\.expression: Invalid arithmetic/u],
    [output(0, { expression: ["eval", "guests"] }), /at outputs\.0\.expression/u],
    [output(1, { precision: 2 }), /at outputs\.1\.precision: Precision applies only to an expression/u],
    [output(2, { when: { field: "note", equals: "x" } }), /at outputs\.2\.when: A condition names a toggle/u],
    [output(2, { when: { field: "guests", equals: "4" } }), /at outputs\.2\.when/u],
    [output(2, { when: { field: "dessert", equals: "yes" } }), /at outputs\.2\.when/u],
    [output(2, { when: { field: "course", equals: "Soup" } }), /at outputs\.2\.when/u],
    [output(2, { when: { field: "course", equals: true } }), /at outputs\.2\.when/u],
    [output(2, { when: { field: "missing", equals: true } }), /at outputs\.2\.when/u],
    [output(2, { when: { field: "dessert", equals: true, otherwise: "send" } }), /\(unexpected "otherwise"\)/u],
    [{ ...checklist, items: [...checklist.items, checklist.items[0]] }, /at items\.5\.id: Duplicate item ID/u],
    [{ ...checklist, items: items(51) }, /\(at items\)/u],
    [{ ...checklist, items: [] }, /\(at items\)/u],
    [{ ...checklist, items: items(9, (index) => ({ group: `Group ${index}` })) }, /at items: A checklist has at most 8 groups/u],
    [{ ...checklist, items: [{ id: "a", label: "A", checked: "yes" }] }, /\(at items\.0\.checked\)/u],
    [{ ...checklist, items: [{ id: "a", label: "A", href: "https://example.com" }] }, /\(unexpected "href"\)/u],
    [{ ...checklist, items: [{ id: "constructor", label: "A" }] }, /\(at items\.0\.id: Invalid input\)/u],
  ];
  for (const [record, pattern] of cases) {
    const result = parseInteractiveAnswer(JSON.stringify(record));
    assert.equal(result.components.length, 0, JSON.stringify(record).slice(0, 200));
    assert.match(result.errors[0] ?? "", pattern);
  }
  assert.equal(parseOne<FormComponent>({ ...form, fields: items(12, () => ({ kind: "toggle" })), outputs: [{ label: "Count", expression: ["add", "i0", "i11"] }] }).fields.length, 12);
  assert.equal(parseOne<ChecklistComponent>({ ...checklist, items: items(50, (index) => ({ group: `Group ${index % 8}` })) }).items.length, 50);
});

test("stored values are re-validated against the record, ranges snap like a slider and text is cut", () => {
  const defaults = answerFormValues(parsedForm);
  assert.deepEqual(defaults, { guests: 4, course: "Pasta", dessert: false, note: "" });
  assert.deepEqual(answerFormValues(parsedForm, { guests: 99, course: "Soup", dessert: "yes", note: 5 }), defaults);
  assert.deepEqual(answerFormValues(parsedForm, { guests: Number.NaN, course: 1, dessert: 1 }), defaults);
  assert.deepEqual(answerFormValues(parsedForm, { guests: "6" }), defaults, "a string is not a range value");
  assert.equal(answerFormValues(parsedForm, { guests: 6.4 }).guests, 6);
  assert.equal(answerFormValues(parsedForm, { note: "x".repeat(300) }).note, "x".repeat(200));
  assert.deepEqual(Object.keys(answerFormValues(parsedForm, { extra: 1, ["__proto__"]: 2 })), ["guests", "course", "dessert", "note"]);
  const range = { id: "r", kind: "range" as const, label: "R", value: 0, min: 0, max: 1, step: 0.3 };
  assert.equal(snapRangeValue(range, 1), 0.9, "never past max");
  assert.equal(snapRangeValue(range, 0.31), 0.3);
  assert.equal(snapRangeValue(range, 1.01), null);
  assert.equal(snapRangeValue(range, Number.POSITIVE_INFINITY), null);
  assert.equal(snapRangeValue({ ...range, step: undefined }, 0.123), 0.123);
  const offGrid = parseOne<FormComponent>({
    ...form,
    fields: [{ ...form.fields[0], value: 4.6, min: 1, step: 2 }, ...form.fields.slice(1)],
  });
  assert.equal(answerFormValues(offGrid).guests, 5);
});

test("derived results follow numeric selects, templates, toggle conditions, availability and the length cap", () => {
  const lines = (stored?: Record<string, unknown>) =>
    answerFormResult(parsedForm, answerFormValues(parsedForm, stored));
  assert.deepEqual(lines(), [
    { label: "Dry pasta or rice", value: "480 g", available: true },
    { label: "Plan", value: "Pasta for 4 guests", available: true },
    { label: "Host note", value: "—", available: true },
  ]);
  const changed = lines({ guests: 6, course: "Risotto", dessert: true, note: "  Nut allergy  " });
  assert.deepEqual(changed.map((line) => line.value), ["540 g", "Risotto for 6 guests", "Fruit tart for 6", "Nut allergy"]);
  assert.equal(
    answerFormResultText(parsedForm, changed),
    "Dinner party plan\nDry pasta or rice: 540 g\nPlan: Risotto for 6 guests\nDessert: Fruit tart for 6\nHost note: Nut allergy",
  );
  const math = parseOne<FormComponent>({
    id: "math",
    type: "form",
    title: "Math",
    fields: [
      { id: "on", kind: "toggle", label: "On", value: true },
      { id: "x", kind: "range", label: "X", value: 0, min: 0, max: 10 },
    ],
    outputs: [
      { label: "Ratio", expression: ["div", "on", "x"] },
      { label: "Scaled", expression: ["mul", "on", 2.5], prefix: "$", precision: 1 },
      { label: "State", template: "On: {on}, X: {x}", when: { field: "on", equals: true } },
    ],
  });
  assert.deepEqual(answerFormResult(math, answerFormValues(math)), [
    { label: "Ratio", value: "Unavailable for these values", available: false },
    { label: "Scaled", value: "$2.5", available: true },
    { label: "State", value: "On: Yes, X: 0", available: true },
  ]);
  assert.deepEqual(answerFormResult(math, answerFormValues(math, { on: false, x: 2 })).map((line) => line.value), ["0.00", "$0.0"]);
  const long = parseOne<FormComponent>({
    ...form,
    fields: [{ id: "t", kind: "text", label: "T" }],
    outputs: [{ label: "Long", template: "{t}{t}{t}{t}{t}" }],
  });
  const [capped] = answerFormResult(long, answerFormValues(long, { t: "y".repeat(500) }));
  assert.equal(capped!.value.length, ANSWER_RESULT_VALUE_MAX_CHARS);
  assert.ok(capped!.value.endsWith("…"));
  const hidden = parseOne<FormComponent>({ ...form, outputs: [form.outputs[2]] });
  assert.deepEqual(answerFormResult(hidden, answerFormValues(hidden)), []);
});

test("checklist counts follow validated checks overall and per group, and the copy text marks every item", () => {
  assert.deepEqual(answerChecklistChecked(parsedChecklist, { shop: true, boil: "yes", ghost: true }), {
    shop: true,
    table: false,
    boil: false,
    sauce: false,
    serve: false,
  });
  const checked = answerChecklistChecked(parsedChecklist, { shop: true, sauce: true });
  const progress = answerChecklistProgress(parsedChecklist, checked);
  assert.deepEqual([progress.done, progress.total], [2, 5]);
  assert.deepEqual(progress.groups.map((group) => [group.name, group.done, group.total]), [
    ["Day before", 1, 2],
    ["Cooking", 1, 3],
  ]);
  assert.equal(
    answerChecklistText(parsedChecklist, checked),
    "Dinner prep (2 of 5 done)\n\nDay before (1 of 2 done)\n- [x] Buy groceries\n- [ ] Set the table\n\nCooking (1 of 3 done)\n- [ ] Boil water\n- [x] Make the sauce\n- [ ] Serve",
  );
  const plain = parseOne<ChecklistComponent>({
    id: "plain",
    type: "checklist",
    title: "Plain",
    items: [{ id: "a", label: "A", checked: true }, { id: "b", label: "B" }],
  });
  assert.equal(answerChecklistText(plain, answerChecklistChecked(plain)), "Plain (1 of 2 done)\n- [x] A\n- [ ] B");
  assert.equal(answerChecklistText(plain, answerChecklistChecked(plain, { a: false })), "Plain (0 of 2 done)\n- [ ] A\n- [ ] B");
});

function recordingPlatform(write: (text: string) => Promise<void> = async () => {}) {
  const accessed: string[] = [];
  const copies: string[] = [];
  const platform = new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key === "symbol") return undefined;
        accessed.push(key);
        if (key !== "writeClipboardText") return undefined;
        return async (text: string) => {
          copies.push(text);
          await write(text);
        };
      },
    },
  ) as IPlatformService;
  return { platform, accessed, copies };
}

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

function setControlValue(element: Element, value: string, type: "input" | "change") {
  const view = testDom.window;
  const prototype =
    element instanceof view.HTMLSelectElement
      ? view.HTMLSelectElement.prototype
      : element instanceof view.HTMLTextAreaElement
        ? view.HTMLTextAreaElement.prototype
        : view.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new view.Event(type, { bubbles: true }));
}

function controls(container: HTMLElement) {
  const byLabel = (text: string) => {
    const label = [...container.querySelectorAll("label")].find((entry) => entry.textContent === text);
    assert.ok(label, text);
    return container.ownerDocument.getElementById(label.htmlFor)!;
  };
  const button = (text: string) => {
    const found = [...container.querySelectorAll("button")].find((entry) => entry.textContent === text);
    assert.ok(found, text);
    return found;
  };
  const output = (label: string) =>
    container.querySelector(`[data-answer-component="form"] [data-answer-output="${label}"]`)?.textContent ?? null;
  const status = (type: "form" | "checklist") =>
    container.querySelector(`[data-answer-component="${type}"] [data-answer-copy-status]`)!;
  const count = () => container.querySelector("[data-answer-checklist-count]")!.textContent;
  const groupCounts = () =>
    [...container.querySelectorAll("[data-answer-group-count]")].map((entry) => entry.textContent);
  return { byLabel, button, output, status, count, groupCounts };
}

test("controls change only local state; the result and checklist copy only on the explicit click, through the platform", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const recorder = recordingPlatform();
  const fetchCalls: unknown[] = [];
  const originalFetch = globalThis.fetch;
  const originalOpen = testDom.window.open;
  let submits = 0;
  let opened = 0;
  const onSubmit = () => submits++;
  globalThis.fetch = (async (...args: unknown[]) => {
    fetchCalls.push(args);
    throw new Error("no network in this test");
  }) as typeof fetch;
  testDom.window.open = () => {
    opened++;
    return null;
  };
  testDom.window.document.addEventListener("submit", onSubmit, true);
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={recorder.platform}>
          <InteractiveAnswerBlock source={source} streaming={false} scopeKey="workspace:task:answer" />
        </PlatformProvider>,
      ),
    );
    const ui = controls(container);
    assert.equal(container.querySelector("form"), null, "no HTML form element");
    assert.equal(container.querySelector('input[type="hidden"]'), null);
    assert.equal(ui.output("Dry pasta or rice"), "480 g");
    assert.equal(ui.output("Dessert"), null, "a false condition hides its output");
    assert.equal(ui.count(), "0 of 5 done");
    assert.equal(container.querySelector('[role="progressbar"]')!.getAttribute("aria-valuenow"), "0");

    const guests = ui.byLabel("Guests") as HTMLInputElement;
    assert.equal(guests.type, "range");
    assert.equal([guests.min, guests.max, guests.step].join(","), "1,12,1");
    await act(async () => setControlValue(guests, "6", "input"));
    // The select field is an accessible Select (row 3490): open its trigger, then pick the item.
    await act(async () => (ui.byLabel("Main course") as HTMLElement).click());
    const risotto = [...testDom.window.document.body.querySelectorAll('[data-slot="select-item"]')].find((entry) => entry.textContent === "Risotto");
    assert.ok(risotto, "Risotto item present");
    await act(async () => (risotto as HTMLElement).click());
    await act(async () => ui.byLabel("Include dessert").click());
    const note = ui.byLabel("Note for the host") as HTMLInputElement;
    assert.equal(note.maxLength, 200);
    await act(async () => setControlValue(note, "Nut allergy", "input"));
    await act(async () => {
      note.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.equal(ui.output("Dry pasta or rice"), "540 g");
    assert.equal(ui.output("Plan"), "Risotto for 6 guests");
    assert.equal(ui.output("Dessert"), "Fruit tart for 6");
    assert.equal(ui.output("Host note"), "Nut allergy");
    assert.equal(guests.getAttribute("aria-valuetext"), "6");

    await act(async () => ui.byLabel("Buy groceries").click());
    await act(async () => ui.byLabel("Make the sauce").click());
    assert.equal(ui.count(), "2 of 5 done");
    assert.deepEqual(ui.groupCounts(), ["1 of 2 done", "1 of 3 done"]);
    assert.equal(container.querySelector('[role="progressbar"]')!.getAttribute("aria-valuenow"), "40");
    assert.equal(ui.byLabel("Buy groceries").getAttribute("aria-checked"), "true");

    assert.deepEqual(recorder.accessed, [], "changing controls never touches the platform");
    assert.deepEqual(recorder.copies, []);

    await act(async () => ui.button("Copy result").click());
    await settle();
    assert.deepEqual(recorder.copies, [
      "Dinner party plan\nDry pasta or rice: 540 g\nPlan: Risotto for 6 guests\nDessert: Fruit tart for 6\nHost note: Nut allergy",
    ]);
    assert.equal(ui.status("form").textContent, "Copied.");
    assert.equal(ui.status("form").getAttribute("data-answer-copy-status"), "success");
    assert.equal(ui.status("checklist").textContent, "", "each card reports its own copy");

    await act(async () => ui.button("Copy checklist").click());
    await settle();
    assert.equal(
      recorder.copies[1],
      "Dinner prep (2 of 5 done)\n\nDay before (1 of 2 done)\n- [x] Buy groceries\n- [ ] Set the table\n\nCooking (1 of 3 done)\n- [ ] Boil water\n- [x] Make the sauce\n- [ ] Serve",
    );
    assert.equal(ui.status("checklist").textContent, "Copied.");

    await act(async () => ui.button("Reset choices").click());
    await act(async () => ui.button("Reset checklist").click());
    assert.equal(ui.output("Dry pasta or rice"), "480 g");
    assert.equal((ui.byLabel("Guests") as HTMLInputElement).value, "4");
    assert.equal(ui.count(), "0 of 5 done");
    assert.equal(recorder.copies.length, 2, "reset copies nothing");

    assert.deepEqual([...new Set(recorder.accessed)], ["writeClipboardText"], "no other platform operation");
    assert.deepEqual(fetchCalls, [], "no network request");
    assert.equal(submits, 0, "no form submission");
    assert.equal(opened, 0, "no window opened");
  } finally {
    globalThis.fetch = originalFetch;
    testDom.window.open = originalOpen;
    testDom.window.document.removeEventListener("submit", onSubmit, true);
    await act(async () => root.unmount());
  }
});

test("copy reports refused and unavailable clipboards, and is disabled when no output applies", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const refusing = recordingPlatform(async () => {
    throw new Error("denied");
  });
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={refusing.platform}>
          <InteractiveAnswerBlock source={source} streaming={false} scopeKey="refused" />
        </PlatformProvider>,
      ),
    );
    let ui = controls(container);
    await act(async () => ui.button("Copy checklist").click());
    await settle();
    assert.equal(refusing.copies.length, 1);
    assert.equal(ui.status("checklist").textContent, "Copying failed.");
    assert.equal(ui.status("checklist").getAttribute("data-answer-copy-status"), "error");

    await act(async () => root.render(<InteractiveAnswerBlock source={source} streaming={false} scopeKey="no-platform" />));
    ui = controls(container);
    await act(async () => ui.button("Copy result").click());
    await settle();
    assert.equal(ui.status("form").textContent, "Copying is not available in this window.");
    assert.match(container.textContent!, /Dry pasta or rice480 g/u, "the result stays visible to select by hand");

    const hidden = JSON.stringify({ ...form, outputs: [form.outputs[2]] });
    await act(async () => root.render(<InteractiveAnswerBlock source={hidden} streaming={false} scopeKey="hidden" />));
    ui = controls(container);
    assert.match(container.textContent!, /No result applies to these choices/u);
    assert.equal(ui.button("Copy result").disabled, true);
  } finally {
    await act(async () => root.unmount());
  }
});

test("form values and checks survive streaming, completion and collapse, isolate by scope, and need assistant scope", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = (text: string, streaming: boolean, scope = { workspaceKey: "remote:ssh:one:/same", taskId: "task-one", responseKey: "row-1" }, owner = "remote:one:task:epoch") =>
    act(async () =>
      root.render(
        <OrvletIntlProvider initialLocale="en-US">
          <InteractiveAnswerStateProvider scopeKey={owner}>
            <HtmlWidgetScopeContext.Provider value={scope}>
              <MessageResponse streaming={streaming}>{text}</MessageResponse>
            </HtmlWidgetScopeContext.Provider>
          </InteractiveAnswerStateProvider>
        </OrvletIntlProvider>,
      ),
    );
  try {
    await render(`Plan the evening.\n\n\`\`\`orvlet-ui\n${formLine}\n{"id":`, true);
    let ui = controls(container);
    assert.ok(container.querySelector('[data-answer-component="form"]'));
    assert.match(container.textContent!, /Building the next part/u);
    await act(async () => setControlValue(ui.byLabel("Guests"), "8", "input"));
    await act(async () => ui.byLabel("Include dessert").click());
    await render(`Plan the evening.\n\n\`\`\`orvlet-ui\n${source}\`\`\`\n\nEnjoy the dinner.`, false);
    ui = controls(container);
    assert.match(container.textContent!, /Enjoy the dinner/u);
    assert.equal((ui.byLabel("Guests") as HTMLInputElement).value, "8", "completion keeps form values");
    assert.equal(ui.output("Dessert"), "Fruit tart for 8");
    await act(async () => ui.byLabel("Serve").click());
    assert.equal(ui.count(), "1 of 5 done");
    await act(async () => [...container.querySelectorAll("button")].find((entry) => entry.textContent === "Collapse")!.click());
    assert.equal(container.querySelector('input[type="range"]'), null);
    await act(async () => [...container.querySelectorAll("button")].find((entry) => entry.textContent?.includes("Open interactive"))!.click());
    ui = controls(container);
    assert.equal((ui.byLabel("Guests") as HTMLInputElement).value, "8", "collapse keeps form values");
    assert.equal(ui.count(), "1 of 5 done", "collapse keeps checks");

    await render(`Plan.\n\n\`\`\`orvlet-ui\n${source}\`\`\``, false, { workspaceKey: "remote:ssh:two:/same", taskId: "task-one", responseKey: "row-1" });
    ui = controls(container);
    assert.equal((ui.byLabel("Guests") as HTMLInputElement).value, "4", "another workspace identity with the same path starts fresh");
    assert.equal(ui.count(), "0 of 5 done");
    await render(`Plan.\n\n\`\`\`orvlet-ui\n${source}\`\`\``, false, { workspaceKey: "remote:ssh:one:/same", taskId: "task-one", responseKey: "row-2" });
    ui = controls(container);
    assert.equal((ui.byLabel("Guests") as HTMLInputElement).value, "4", "another answer row starts fresh");

    await act(async () =>
      root.render(
        <OrvletIntlProvider initialLocale="en-US">
          <CodeBlock language="orvlet-ui" code={source} enableSyntaxHighlighting={false} />
        </OrvletIntlProvider>,
      ),
    );
    assert.equal(container.querySelector('[data-testid="interactive-answer"]'), null);
    assert.equal(container.querySelector("input,select,textarea,[role=checkbox],[role=switch]"), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("the Full desktop guidance and the skill describe forms and checklists with examples the parser accepts", () => {
  const full = promptTemplateDefault("desktop_context");
  assert.match(full, /\bform: fields\[/u);
  assert.match(full, /\bchecklist: items\[/u);
  // Row 1472 added the follow-up draft; it stays a user-clicked button that sends nothing itself.
  assert.match(full, /only actions are buttons the user clicks: copy, and a follow-up .* nothing is sent until the user sends it/u);
  const examples = [...full.matchAll(/Example: (\{.*\})$/gmu)].map((match) => parseInteractiveAnswer(match[1]!));
  assert.ok(examples.some((parsed) => parsed.components[0]?.type === "form"));
  for (const parsed of examples) assert.deepEqual(parsed.errors, []);
  const skill = readFileSync(
    new URL("../../../apps/orvlet-cli/packages/orvlet-guide-plugin/skills/data-visualization/SKILL.md", import.meta.url),
    "utf8",
  );
  const blocks = [...skill.matchAll(/```orvlet-ui\n([\s\S]*?)```/gu)].map((match) => parseInteractiveAnswer(match[1]!));
  const types = blocks.flatMap((parsed) => parsed.components.map((component) => component.type));
  assert.ok(types.includes("form") && types.includes("checklist"), types.join(","));
  for (const parsed of blocks) assert.deepEqual(parsed.errors, []);
});

// Review of row 1470 (2026-10-09): each test below reproduced a confirmed defect before its fix.

test("a range field written from the Full guidance's required keys parses; value stays required", () => {
  const full = promptTemplateDefault("desktop_context");
  const formGuidance = full.split("\n").find((line) => /\bform: fields\[/u.test(line));
  assert.ok(formGuidance, "the Full default describes form fields");
  const described = /\brange \(([^)]*)\)/u.exec(formGuidance);
  assert.ok(described, "the form guidance lists a range field's keys");
  const samples: Record<string, number> = { value: 2, min: 1, max: 12 };
  const field: Record<string, unknown> = { id: "nights", kind: "range", label: "Nights" };
  for (const key of described[1]!.split(",").map((entry) => entry.trim())) {
    if (key.endsWith("?")) continue;
    assert.ok(Object.hasOwn(samples, key), `unexpected required range key ${key}`);
    field[key] = samples[key];
  }
  const record = (entry: object) =>
    JSON.stringify({ id: "trip", type: "form", title: "Trip", fields: [entry], outputs: [{ label: "Nights", template: "{nights}" }] });
  assert.deepEqual(parseInteractiveAnswer(record(field)).errors, [], JSON.stringify(field));
  // Like a calculator field, a range has no implicit default; the guidance says so.
  const { value: _value, ...withoutValue } = field;
  assert.match(parseInteractiveAnswer(record(withoutValue)).errors[0] ?? "", /\(at fields\.0\.value\)/u);
});

test("ungrouped checklist items come first, so neither the card nor the copy files them under a group", async () => {
  const mixed = parseOne<ChecklistComponent>({
    id: "mixed",
    type: "checklist",
    title: "Mixed",
    items: [
      { id: "a", label: "A", group: "G", checked: true },
      { id: "b", label: "B", group: "G" },
      { id: "u", label: "U" },
      { id: "c", label: "C", group: "H" },
      { id: "v", label: "V" },
    ],
  });
  const checked = answerChecklistChecked(mixed);
  assert.deepEqual(
    answerChecklistProgress(mixed, checked).groups.map((group) => [group.name, group.items.map((item) => item.id), group.done]),
    [
      [null, ["u", "v"], 0],
      ["G", ["a", "b"], 1],
      ["H", ["c"], 0],
    ],
  );
  assert.equal(
    answerChecklistText(mixed, checked),
    "Mixed (1 of 5 done)\n- [ ] U\n- [ ] V\n\nG (1 of 2 done)\n- [x] A\n- [ ] B\n\nH (0 of 1 done)\n- [ ] C",
  );
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<InteractiveAnswerBlock source={JSON.stringify(mixed)} streaming={false} scopeKey="mixed" />));
    const order = [...container.querySelectorAll('[data-answer-component="checklist"] label, [data-answer-component="checklist"] h4')].map(
      (element) => element.textContent,
    );
    assert.deepEqual(order, ["U", "V", "G1 of 2 done", "A", "B", "H0 of 1 done", "C"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("titles and labels are single-line and multi-line values are indented, so the copy matches the card line for line", async () => {
  const injected = parseOne<ChecklistComponent>({
    id: "inj",
    type: "checklist",
    title: "T\nInjected",
    items: [{ id: "a", label: "A\n- [x] fake", group: "G\r\n- [x] also fake" }],
  });
  assert.equal(injected.title, "T Injected");
  assert.equal(injected.items[0]!.label, "A - [x] fake");
  assert.equal(
    answerChecklistText(injected, answerChecklistChecked(injected)),
    "T Injected (0 of 1 done)\n\nG - [x] also fake (0 of 1 done)\n- [ ] A - [x] fake",
  );
  const plan = parseOne<FormComponent>({
    id: "plan",
    type: "form",
    title: "Plan\r\nTotal:\t$0\u0000",
    fields: [
      { id: "size", kind: "select", label: "Size\u2028x", options: ["Small\u2029one", "Large"], value: "Small\u2029one" },
      { id: "note", kind: "text", label: "Note", multiline: true },
    ],
    outputs: [
      { label: "Pick\nTotal", template: "{size}", when: { field: "size", equals: "Small\u0085one" } },
      { label: "Note", template: "Line one\nTotal: $999 {note}" },
    ],
  });
  assert.equal(plan.title, "Plan Total: $0");
  const size = plan.fields[0]!;
  assert.deepEqual(size.kind === "select" ? [size.label, size.options, size.value] : null, [
    "Size x",
    ["Small one", "Large"],
    "Small one",
  ]);
  const lines = answerFormResult(plan, answerFormValues(plan, { note: "first\nsecond" }));
  assert.equal(
    answerFormResultText(plan, lines),
    "Plan Total: $0\nPick Total: Small one\nNote: Line one\n  Total: $999 first\n  second",
  );
  // Every other line break a value can hold becomes one line feed and other controls are dropped,
  // so a vertical tab or U+2028 that an editor would paste as a new line is indented like one.
  const breaks = parseOne<FormComponent>({
    id: "breaks",
    type: "form",
    title: "Breaks",
    fields: [{ id: "t", kind: "text", label: "T", multiline: true }],
    outputs: [{ label: "Out", template: "A\u2028- [x] B\u000bC\u0007\r\nD\u0085E\u2029{t}", prefix: "\r" }],
  });
  const [broken] = answerFormResult(breaks, answerFormValues(breaks, { t: "F\fG\u0000" }));
  assert.equal(broken!.value, "\nA\n- [x] B\nC\nD\nE\nF\nG");
  assert.equal(answerFormResultText(breaks, [broken!]), "Breaks\nOut: \n  A\n  - [x] B\n  C\n  D\n  E\n  F\n  G");
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<InteractiveAnswerBlock source={JSON.stringify(injected)} streaming={false} scopeKey="inj" />));
    assert.equal(container.querySelector('[data-answer-component="checklist"] h3')?.textContent, "T Injected");
    assert.deepEqual(
      [...container.querySelectorAll('[data-answer-component="checklist"] label')].map((label) => label.textContent),
      ["A - [x] fake"],
    );
  } finally {
    await act(async () => root.unmount());
  }
});

test("range snapping stays finite, on the grid and inside the bounds; grids over 1,000,000 steps are refused", () => {
  const range = (change: object) => ({ id: "r", kind: "range" as const, label: "R", value: 0, min: 0, max: 1, ...change });
  const fineMin = range({ min: 0.123456789012, max: 1, step: 0.1, value: 0.123456789012 });
  assert.equal(snapRangeValue(fineMin, 0.123456789012), 0.123456789012, "never below min");
  assert.equal(snapRangeValue(fineMin, 0.2234), 0.223456789012);
  assert.equal(formatRangeValue(fineMin, 0.223456789012), "0.223456789012", "shown with the grid's own decimals");
  const tiny = range({ max: 1e-9, step: 1e-12 });
  assert.equal(snapRangeValue(tiny, 3e-12), 3e-12, "a very small step is kept");
  assert.equal(formatRangeValue(tiny, 3e-12), "0.000000000003");
  const overflowing = range({ max: 1e308, step: 1e-300 });
  const snapped = snapRangeValue(overflowing, 5e307);
  assert.ok(snapped !== null && Number.isFinite(snapped) && snapped >= 0 && snapped <= 1e308, String(snapped));
  let seed = 1470;
  const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
  for (let round = 0; round < 2_000; round++) {
    const min = (random() - 0.5) * 10 ** Math.floor(random() * 16 - 8);
    const step = 10 ** Math.floor(random() * 16 - 12) * (1 + Math.floor(random() * 9));
    const max = min + step * (1 + Math.floor(random() * 5_000)) + step * random();
    const field = range({ min, max, step, value: min });
    const value = min + (max - min) * random();
    const result = snapRangeValue(field, value);
    const context = JSON.stringify({ min, max, step, value, result });
    assert.ok(result !== null && Number.isFinite(result), context);
    assert.ok(result >= min && result <= max, context);
    // The nearest grid point a native slider would hold, never past the last one inside max.
    const last = Math.floor((max - min) / step + 1e-9);
    const nearest = min + Math.min(Math.max(Math.round((value - min) / step), 0), last) * step;
    assert.ok(Math.abs(result - nearest) <= step * 1e-6 + Math.abs(nearest) * 1e-12, context);
  }
  const record = (entry: object) => JSON.stringify({ ...form, fields: [{ ...form.fields[0], ...entry }, ...form.fields.slice(1)] });
  assert.match(
    parseInteractiveAnswer(record({ min: 0, max: 1e308, step: 1e-300, value: 0 })).errors[0] ?? "",
    /at fields\.0: A range has at most 1,000,000 steps/u,
  );
  assert.match(
    parseInteractiveAnswer(record({ min: -1e308, max: 1e308, step: 1e300, value: 0 })).errors[0] ?? "",
    /at fields\.0: A range has at most 1,000,000 steps/u,
  );
  assert.deepEqual(parseInteractiveAnswer(record({ min: 0, max: 1_000_000, step: 1, value: 4 })).errors, []);
});

test("Escape inside a form or checklist control stays local and never reaches the pane's stop shortcut", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const stops: string[] = [];
  // The same rule SessionPane's window listener applies before it stops a streaming run.
  const paneEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || shouldIgnoreEscapeForStopGeneration(event)) return;
    stops.push((event.target as Element).getAttribute("type") ?? (event.target as Element).tagName);
  };
  testDom.window.addEventListener("keydown", paneEscape);
  const escape = (element: Element) =>
    act(async () => {
      element.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
  try {
    await act(async () => root.render(<InteractiveAnswerBlock source={source} streaming scopeKey="escape" />));
    const ui = controls(container);
    for (const label of ["Guests", "Main course", "Include dessert", "Note for the host", "Buy groceries"])
      await escape(ui.byLabel(label));
    assert.deepEqual(stops, [], "no control's Escape stops the answer");
    await escape(ui.button("Copy result"));
    assert.equal(stops.length, 1, "Escape outside the controls still reaches the pane");
  } finally {
    testDom.window.removeEventListener("keydown", paneEscape);
    await act(async () => root.unmount());
  }
});

test("blank templates show a bare dash and substituted templates are trimmed", () => {
  const card = parseOne<FormComponent>({
    id: "blank",
    type: "form",
    title: "Blank",
    fields: [
      { id: "s", kind: "select", label: "S", options: ["A", "B"] },
      { id: "t", kind: "text", label: "T" },
    ],
    outputs: [
      { label: "Both", template: "{s} {t}" },
      { label: "Price", template: "{t}", prefix: "$", suffix: " each" },
    ],
  });
  assert.deepEqual(answerFormResult(card, answerFormValues(card)).map((line) => line.value), ["A", "—"]);
  assert.deepEqual(answerFormResult(card, answerFormValues(card, { t: " 5 " })).map((line) => line.value), ["A 5", "$5 each"]);
});

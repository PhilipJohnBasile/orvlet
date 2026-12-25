// Row 3490: ItemForm uses the accessible Radix Select instead of raw
// <select> controls, preserving aria-labels, selected values and save gating.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/learningPlanParts.row3490.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { PlanView } from "@orvlet/shared/learning-plans";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ItemForm, type ItemDraft } from "../src/learning/learningPlanParts.js";

const SETTLE = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

const PLAN: PlanView = {
  id: "plan-1",
  title: "Test plan",
  goals: [],
  targets: [{ id: "target-1", name: "Example University" }],
  items: [],
  issues: [],
  createdAt: 1,
  updatedAt: 1,
};

const INITIAL: ItemDraft = {
  id: "item-1",
  kind: "deadline",
  title: "",
  target: "",
  due: "",
  dateState: "confirmed",
  sourceLabel: "",
  sourceReference: "",
  checkedOn: "2026-12-20",
  notes: "",
};

function renderForm() {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <OrvletIntlProvider>
        <ItemForm plan={PLAN} initial={INITIAL} busy={false} label="Save" onSave={() => {}} onCancel={() => {}} />
      </OrvletIntlProvider>,
    );
  });
  return { container, root };
}

test("row 3490: no raw select controls; triggers show selected values", async () => {
  const { container, root } = renderForm();
  await SETTLE();
  // Radix renders one hidden, aria-hidden native select per Select as an
  // accessibility fallback; no user-facing raw <select> may remain.
  const visibleSelects = [...container.querySelectorAll("select")].filter((el) => el.getAttribute("aria-hidden") !== "true");
  assert.equal(visibleSelects.length, 0);
  const kindTrigger = container.querySelector('[aria-label="Kind"]');
  const targetTrigger = container.querySelector('[aria-label="Institution or program"]');
  const dateTrigger = container.querySelector('[aria-label="Date state"]');
  assert.ok(kindTrigger, "kind trigger present");
  assert.ok(targetTrigger, "target trigger present");
  assert.ok(dateTrigger, "date state trigger present");
  assert.match(kindTrigger!.textContent ?? "", /Deadline/);
  assert.match(dateTrigger!.textContent ?? "", /Confirmed/);
  assert.match(targetTrigger!.textContent ?? "", /None/);
  act(() => root.unmount());
});

test("row 3490: Save stays disabled until a title and due date are entered", async () => {
  const { container, root } = renderForm();
  await SETTLE();
  const save = container.querySelector('[data-testid="plan-item-save"]') as HTMLButtonElement | null;
  assert.ok(save);
  assert.equal(save.disabled, true);
  const title = container.querySelector('[aria-label="Title"]') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(title, "Submit application");
    title.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
  await SETTLE();
  assert.equal(save.disabled, true);
  const due = container.querySelector('[aria-label="Due date"]') as HTMLInputElement;
  act(() => {
    setter.call(due, "2027-01-15");
    due.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
  await SETTLE();
  assert.equal(save.disabled, false);
  act(() => root.unmount());
});

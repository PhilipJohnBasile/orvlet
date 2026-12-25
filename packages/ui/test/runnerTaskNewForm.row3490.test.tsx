// Row 3490: RunnerTaskNewForm uses the accessible Radix Select instead of raw
// <select> controls, preserving testids, label association and submit gating.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/runnerTaskNewForm.row3490.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { RunnerEnvironmentSummary } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { RunnerTaskNewForm } from "../src/runner-tasks/RunnerTaskNewForm.js";

const SETTLE = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

const ENVIRONMENTS: RunnerEnvironmentSummary[] = [
  {
    environment: { name: "build-box", host: "build.example", directory: "/srv/build" },
    identity: "ssh://build.example/srv/build",
    provision: null,
  },
];

function renderForm() {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <OrvletIntlProvider>
        <RunnerTaskNewForm environments={ENVIRONMENTS} busy={false} onStart={() => {}} onCancel={() => {}} />
      </OrvletIntlProvider>,
    );
  });
  return { container, root };
}

test("row 3490: no raw select controls; triggers carry testids and show selected values", async () => {
  const { container, root } = renderForm();
  await SETTLE();
  // Radix renders one hidden, aria-hidden native select per Select as an
  // accessibility fallback; no user-facing raw <select> may remain.
  const visibleSelects = [...container.querySelectorAll("select")].filter((el) => el.getAttribute("aria-hidden") !== "true");
  assert.equal(visibleSelects.length, 0);
  const environmentTrigger = container.querySelector('[data-testid="runner-task-environment"]');
  const modeTrigger = container.querySelector('[data-testid="runner-task-mode"]');
  assert.ok(environmentTrigger, "environment trigger present");
  assert.ok(modeTrigger, "mode trigger present");
  assert.match(environmentTrigger!.textContent ?? "", /build-box/);
  assert.match(modeTrigger!.textContent ?? "", /Edit/);
  assert.equal(environmentTrigger!.getAttribute("id"), "runner-task-environment");
  assert.equal(modeTrigger!.getAttribute("id"), "runner-task-mode");
  act(() => root.unmount());
});

test("row 3490: Start stays disabled until an instruction is entered", async () => {
  const { container, root } = renderForm();
  await SETTLE();
  const start = container.querySelector('[data-testid="runner-task-start"]') as HTMLButtonElement | null;
  assert.ok(start);
  assert.equal(start.disabled, true);
  const instruction = container.querySelector('[data-testid="runner-task-instruction"]') as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setter.call(instruction, "Run the checks");
    instruction.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
  await SETTLE();
  assert.equal(start.disabled, false);
  act(() => root.unmount());
});

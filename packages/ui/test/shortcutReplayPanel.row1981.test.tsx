// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/shortcutReplayPanel.row1981.test.tsx
// specs/learned-shortcut-replay.md: the panel lists every step that will run — tool, subject,
// recorded approval scope and state — says no model is used, and asks only for the next pending
// step. Approve and Deny go to the page's callbacks; the panel itself runs nothing.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ShortcutReplayPanel, type ShortcutReplayStepView } from "../src/shortcuts/ShortcutReplayPanel.js";

const flush = async () => {
  for (let index = 0; index < 4; index += 1) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
};

function step(number: number, overrides: Partial<ShortcutReplayStepView> = {}): ShortcutReplayStepView {
  return {
    number,
    tool: number === 1 ? "computer_use_click" : "computer_use_type_text",
    detail: number === 1 ? "in Notes" : "Order 42 shipped",
    approvalScope: number === 1 ? "once" : "project",
    status: "pending",
    ...overrides,
  };
}

test("the panel shows what will run, says no model is used, and asks for the next pending step", async () => {
  const doc = testDom.window.document;
  const approvals: number[] = [];
  const denials: number[] = [];
  const root = createRoot(doc.getElementById("root")!);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <ShortcutReplayPanel
          trigger="Check the order status"
          steps={[step(1), step(2)]}
          onApprove={(number) => approvals.push(number)}
          onDeny={(number) => denials.push(number)}
        />
      </OrvletIntlProvider>,
    ),
  );
  await flush();

  assert.match(doc.querySelector("[data-testid=shortcut-replay-intro]")?.textContent ?? "", /without asking the model/u);
  assert.match(doc.querySelector("[data-testid=shortcut-replay-nomodel]")?.textContent ?? "", /No model is used/u);
  assert.equal(doc.querySelector("[data-testid=shortcut-replay-trigger]")?.textContent, "Check the order status");

  const steps = [...doc.querySelectorAll<HTMLElement>("[data-testid=shortcut-replay-step]")];
  assert.equal(steps.length, 2);
  assert.equal(steps[0]?.dataset.shortcutStep, "1");
  assert.match(steps[0]?.textContent ?? "", /computer_use_click/u);
  assert.match(steps[0]?.textContent ?? "", /in Notes/u);
  assert.match(steps[0]?.textContent ?? "", /approved this step once before/u);
  assert.equal(steps[1]?.dataset.shortcutStatus, "pending");
  assert.match(steps[1]?.textContent ?? "", /approved this step for this project before/u);

  // Only the first pending step offers the buttons; the second waits its turn.
  assert.ok(steps[0]?.querySelector("[data-testid=shortcut-replay-approve]"), "the next pending step is asked");
  assert.equal(steps[1]?.querySelector("[data-testid=shortcut-replay-approve]"), null, "second pending step waits");
  const approveButtons = [...doc.querySelectorAll<HTMLButtonElement>("[data-testid=shortcut-replay-approve]")];
  assert.equal(approveButtons.length, 1);
  await act(async () => approveButtons[0]!.click());
  assert.deepEqual(approvals, [1]);
  const denyButtons = [...doc.querySelectorAll<HTMLButtonElement>("[data-testid=shortcut-replay-deny]")];
  await act(async () => denyButtons[0]!.click());
  assert.deepEqual(denials, [1]);
  await act(async () => root.unmount());
});

test("step states and the outcome sentence follow the replay", async () => {
  const doc = testDom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <ShortcutReplayPanel
          trigger="Ship it"
          steps={[step(1, { status: "done" }), step(2, { status: "denied" }), step(3, { status: "skipped" })]}
          stoppedAt={2}
          onApprove={() => {}}
          onDeny={() => {}}
        />
      </OrvletIntlProvider>,
    ),
  );
  await flush();

  const steps = [...doc.querySelectorAll<HTMLElement>("[data-testid=shortcut-replay-step]")];
  assert.deepEqual(steps.map((item) => item.dataset.shortcutStatus), ["done", "denied", "skipped"]);
  assert.match(steps[1]?.textContent ?? "", /Denied — the replay stopped here/u);
  assert.match(steps[2]?.textContent ?? "", /Skipped/u);
  assert.match(doc.querySelector("[data-testid=shortcut-replay-outcome]")?.textContent ?? "", /stopped at step 2/u);
  assert.equal(doc.querySelector("[data-testid=shortcut-replay-approve]"), null, "nothing is asked after a stop");

  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <ShortcutReplayPanel
          trigger="Ship it"
          steps={[step(1, { status: "done" }), step(2, { status: "done" })]}
          onApprove={() => {}}
          onDeny={() => {}}
        />
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  assert.match(doc.querySelector("[data-testid=shortcut-replay-outcome]")?.textContent ?? "", /All 2 steps ran/u);
  await act(async () => root.unmount());
});

test("an approving page marks the step approved and busy disables the buttons", async () => {
  const doc = testDom.window.document;
  const root = createRoot(doc.getElementById("root")!);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <ShortcutReplayPanel
          trigger="Ship it"
          steps={[step(1, { status: "approved" }), step(2)]}
          busy
          onApprove={() => {}}
          onDeny={() => {}}
        />
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  const steps = [...doc.querySelectorAll<HTMLElement>("[data-testid=shortcut-replay-step]")];
  assert.match(steps[0]?.querySelector("[data-testid^=shortcut-replay-status]")?.textContent ?? "", /Approved — running/u);
  // The approved step no longer offers buttons; the next pending one does, but disabled while busy.
  const buttons = [...doc.querySelectorAll<HTMLButtonElement>("[data-testid=shortcut-replay-approve]")];
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0]?.disabled, true);
  await act(async () => root.unmount());
});

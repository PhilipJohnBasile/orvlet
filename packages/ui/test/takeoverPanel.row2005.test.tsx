// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/takeoverPanel.row2005.test.tsx
// specs/takeover-audit.md: the panel shows who holds control, lets the user take control at an
// approval point and hand it back, decides the open approval themselves, and lists the recorded
// audit. Presentational: every action goes to the page's callbacks; the panel runs nothing.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TakeoverPanel, type TakeoverPanelProps } from "../src/takeover/TakeoverPanel.js";

const flush = async () => {
  for (let index = 0; index < 4; index += 1) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
};

function render(panel: TakeoverPanelProps) {
  return (
    <OrvletIntlProvider>
      <TakeoverPanel {...panel} />
    </OrvletIntlProvider>
  );
}

test("while the agent holds control the user can take control; the audit lists what was recorded", async () => {
  const doc = testDom.window.document;
  const calls: string[] = [];
  const root = createRoot(doc.getElementById("root")!);
  await act(async () =>
    root.render(
      render({
        owner: "agent",
        audit: ["1. The agent approved computer_use_click (step 1)", "2. You took control (step 2)"],
        onTakeControl: () => calls.push("take"),
        onHandBack: () => calls.push("back"),
      }),
    ),
  );
  await flush();

  const panel = doc.querySelector<HTMLElement>("[data-testid=takeover-panel]");
  assert.equal(panel?.dataset.takeoverOwner, "agent");
  assert.equal(doc.querySelector("[data-testid=takeover-handback]"), null, "nothing to hand back yet");
  assert.match(doc.querySelector("[data-testid=takeover-recorded]")?.textContent ?? "", /recorded for replay/u);

  const entries = [...doc.querySelectorAll("[data-testid=takeover-audit-entry]")];
  assert.equal(entries.length, 2);
  assert.match(entries[0]?.textContent ?? "", /approved computer_use_click/u);
  assert.match(entries[1]?.textContent ?? "", /took control/u);
  assert.equal(doc.querySelector("[data-testid=takeover-audit-empty]"), null);

  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=takeover-take-control]")!.click());
  assert.deepEqual(calls, ["take"]);
  await act(async () => root.unmount());
});

test("while the user holds control the agent is paused, the open approval is theirs, and they hand back", async () => {
  const doc = testDom.window.document;
  const calls: string[] = [];
  const root = createRoot(doc.getElementById("root")!);
  await act(async () =>
    root.render(
      render({
        owner: "user",
        pendingStep: { tool: "mcp__node_repl__js", step: 3, total: 5 },
        audit: [],
        onTakeControl: () => calls.push("take"),
        onHandBack: () => calls.push("back"),
        onDecide: (decision) => calls.push(`${decision.kind}:${decision.tool}:${decision.step}`),
      }),
    ),
  );
  await flush();

  assert.equal(doc.querySelector<HTMLElement>("[data-testid=takeover-panel]")?.dataset.takeoverOwner, "user");
  assert.match(doc.querySelector("[data-testid=takeover-agent-paused]")?.textContent ?? "", /will not act while you have control/u);
  const pending = doc.querySelector("[data-testid=takeover-pending-step]");
  assert.match(pending?.textContent ?? "", /Step 3 of 5/u);
  assert.match(pending?.textContent ?? "", /mcp__node_repl__js/u);
  assert.equal(doc.querySelector("[data-testid=takeover-take-control]"), null, "already in control");
  assert.match(doc.querySelector("[data-testid=takeover-audit-empty]")?.textContent ?? "", /No action decisions recorded/u);

  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=takeover-approve]")!.click());
  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=takeover-deny]")!.click());
  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=takeover-handback]")!.click());
  assert.deepEqual(calls, ["approve:mcp__node_repl__js:3", "deny:mcp__node_repl__js:3", "back"]);
  await act(async () => root.unmount());
});

test("without a pending approval the user still takes control and hands back", async () => {
  const doc = testDom.window.document;
  const calls: string[] = [];
  const root = createRoot(doc.getElementById("root")!);
  await act(async () =>
    root.render(
      render({
        owner: "user",
        audit: ["1. You took control"],
        onTakeControl: () => calls.push("take"),
        onHandBack: () => calls.push("back"),
      }),
    ),
  );
  await flush();
  assert.equal(doc.querySelector("[data-testid=takeover-pending-step]"), null);
  await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=takeover-handback]")!.click());
  assert.deepEqual(calls, ["back"]);
  await act(async () => root.unmount());
});

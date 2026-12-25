import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ConversationPlanCard } from "../src/v4/ConversationPlanCard.js";
import { addOpenInEditorListener, requestOpenInEditor } from "../src/lib/openInEditorRequest.js";
const document = testDom.window.document;

test("phase 2c: the plan card is collapsed when empty, keeps its children mounted and toggles", async () => {
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () =>
      root.render(
        <ConversationPlanCard workspaceKey="w" taskId="empty-plan" agentItemCount={0}>
          <span data-testid="plan-child">Add a plan item</span>
        </ConversationPlanCard>,
      ),
    );
    const card = document.querySelector('[data-testid="conversation-plan-card"]')!;
    assert.equal(card.getAttribute("data-expanded"), "false");
    // Round 1 (finding 11): an empty plan shows one quiet "Add a plan item" row, not a "Plan / No items yet" band.
    assert.equal(card.getAttribute("data-empty"), "true");
    const toggle = document.querySelector('[data-testid="conversation-plan-card-toggle"]')!;
    assert.match(toggle.textContent ?? "", /Add a plan item/);
    assert.doesNotMatch(toggle.textContent ?? "", /No items yet/);
    assert.ok(document.querySelector('[data-testid="plan-child"]'), "children stay mounted while collapsed");
    await act(async () => {
      (document.querySelector('[data-testid="conversation-plan-card-toggle"]') as HTMLElement).click();
    });
    assert.equal(card.getAttribute("data-expanded"), "true");
    await act(async () =>
      root.render(
        <ConversationPlanCard workspaceKey="w" taskId="empty-plan" agentItemCount={0} readOnly>
          <span />
        </ConversationPlanCard>,
      ),
    );
    assert.equal(document.querySelector('[data-testid="conversation-plan-card"]'), null, "a read-only empty plan renders nothing");
  } finally {
    await act(async () => root.unmount());
  }
});

test("phase 2c: Open in editor from the palette reaches the mounted header button, and reports when none is mounted", () => {
  assert.equal(requestOpenInEditor(), false);
  let calls = 0;
  const dispose = addOpenInEditorListener(() => {
    calls += 1;
  });
  assert.equal(requestOpenInEditor(), true);
  assert.equal(calls, 1);
  dispose();
  assert.equal(requestOpenInEditor(), false);
});

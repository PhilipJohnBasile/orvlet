// Row 2553: a rail along the conversation edge lists each prompt the user sent, shows the prompt text on hover
// and scrolls to it on click. The real ConversationTurnNavigator and its item builder run over real render units.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/turnNavigatorRail.row2553.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ConversationTurnNavigator } from "../src/v4/ConversationTurnNavigator.js";
import { buildConversationTurnNavigatorItems } from "../src/v4/conversationTurnNavigatorHelpers.js";
import { buildConversationTurnRenderUnits } from "../src/v4/conversationTurnRenderUnits.js";

const at = { createdAt: 1, revision: 1 };
const rows = [
  { ...at, rowId: 1, turnId: "t1", kind: "turnHeader", origin: "userInput", state: "completedSuccess", startedAt: 1 },
  { ...at, rowId: 2, turnId: "t1", kind: "userInput", origin: "realUser", text: "Set up the parser", entityId: "u1" },
  { ...at, rowId: 3, turnId: "t1", kind: "assistantText", assistantResponseId: "a1", text: "Parser ready.", state: "complete" },
  { ...at, rowId: 4, turnId: "t2", kind: "turnHeader", origin: "userInput", state: "completedSuccess", startedAt: 2 },
  { ...at, rowId: 5, turnId: "t2", kind: "userInput", origin: "realUser", text: "Now add error recovery", entityId: "u2" },
  { ...at, rowId: 6, turnId: "t2", kind: "assistantText", assistantResponseId: "a2", text: "Recovery added.", state: "complete" },
] as unknown as ConversationRow[];
const labels = { assistantEmptyPreview: "(no reply)", assistantRunningPreview: "(working)", userFallbackPreview: "(prompt)" };

test("the rail has one entry per user prompt, carrying the prompt text for the hover preview", () => {
  const units = buildConversationTurnRenderUnits(rows);
  const items = buildConversationTurnNavigatorItems(units, labels);
  assert.deepEqual(items.map((item) => item.userPreview), ["Set up the parser", "Now add error recovery"]);
  assert.deepEqual(items.map((item) => item.rowId), [2, 5]);
  assert.deepEqual(items.map((item) => item.assistantPreview), ["Parser ready.", "Recovery added."]);
});

test("the rendered rail shows an entry per prompt and a click jumps to that prompt", async () => {
  const units = buildConversationTurnRenderUnits(rows);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const jumps: Array<{ unitIndex: number; rowId: number }> = [];
  // JSDOM has no layout; give the rail's scroll element a size so the virtualizer renders its entries.
  const proto = testDom.window.HTMLElement.prototype;
  const heights = Object.getOwnPropertyDescriptor(proto, "offsetHeight");
  const widths = Object.getOwnPropertyDescriptor(proto, "offsetWidth");
  Object.defineProperty(proto, "offsetHeight", { configurable: true, get: () => 200 });
  Object.defineProperty(proto, "offsetWidth", { configurable: true, get: () => 36 });
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ConversationTurnNavigator
            renderUnits={units}
            scrollOffsetPx={0}
            viewportHeightPx={600}
            virtualItems={[]}
            onJumpToQuery={(target) => jumps.push(target)}
          />
        </OrvletIntlProvider>,
      ),
    );
    const nav = container.querySelector("nav");
    assert.ok(nav, "the rail renders with two or more prompts");
    assert.equal(nav.getAttribute("data-item-count"), "2");
    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button[data-query-row-id]")];
    assert.equal(buttons.length, 2);
    // Hovering an entry shows the prompt text (Radix hover card, opened by a mouse pointer).
    await act(async () => {
      const event = new testDom.window.MouseEvent("pointerover", { bubbles: true, relatedTarget: testDom.window.document.body });
      Object.defineProperty(event, "pointerType", { value: "mouse" });
      buttons[1]!.dispatchEvent(event);
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    assert.match(testDom.window.document.body.textContent ?? "", /Now add error recovery/u, "the hover preview shows the prompt text");
    await act(async () => buttons[1]!.click());
    assert.deepEqual(jumps, [{ unitIndex: 1, rowId: 5 }]);
  } finally {
    if (heights) Object.defineProperty(proto, "offsetHeight", heights); else delete (proto as unknown as Record<string, unknown>).offsetHeight;
    if (widths) Object.defineProperty(proto, "offsetWidth", widths); else delete (proto as unknown as Record<string, unknown>).offsetWidth;
    await act(async () => root.unmount());
  }
});

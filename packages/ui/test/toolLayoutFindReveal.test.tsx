// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Find in conversation opens the tool card that holds a hit (specs/runtime-and-ui-performance.md,
// "Long-thread indexing"): a card opens for its own call or a call it groups, only when it can open,
// and never answers for a call it does not hold. Run with:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/toolLayoutFindReveal.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ToolLayout } from "../src/ToolCallBlocks/ToolLayout.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { requestConversationFindReveal } from "../src/v4/conversationFindHighlightDom.js";

void testDom;

function mount(element: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<OrvletIntlProvider>{element}</OrvletIntlProvider>);
  });
  return {
    container,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

const card = (props: Partial<React.ComponentProps<typeof ToolLayout>> & { toolId: string }) => (
  <ToolLayout
    icon={<span />}
    kindLabel="Shell"
    primaryText="pnpm test"
    title="Shell command"
    content={<pre>details-word in the output</pre>}
    {...props}
  />
);

test("a collapsed card opens for a hit in its own call, once", () => {
  const view = mount(card({ toolId: "call_find_1", persistOpenKey: "find-reveal-1" }));
  try {
    assert.doesNotMatch(view.container.textContent ?? "", /details-word/u, "collapsed details are not rendered");
    let handled = false;
    act(() => {
      handled = requestConversationFindReveal({ rowId: 7, toolCallId: "call_find_1" });
    });
    assert.equal(handled, true);
    assert.match(view.container.textContent ?? "", /details-word/u, "the details are rendered after the reveal");
    let again = true;
    act(() => {
      again = requestConversationFindReveal({ rowId: 7, toolCallId: "call_find_1" });
    });
    assert.equal(again, false, "an open card does not answer again");
  } finally {
    view.unmount();
  }
});

test("a group card opens for a call it groups and ignores other calls", () => {
  const view = mount(
    card({ toolId: "execute:call_a", persistOpenKey: "find-reveal-2", revealToolIds: ["call_a", "call_b"] }),
  );
  try {
    let other = true;
    act(() => {
      other = requestConversationFindReveal({ rowId: 9, toolCallId: "call_elsewhere" });
    });
    assert.equal(other, false);
    assert.doesNotMatch(view.container.textContent ?? "", /details-word/u);
    let handled = false;
    act(() => {
      handled = requestConversationFindReveal({ rowId: 9, toolCallId: "call_b" });
    });
    assert.equal(handled, true);
    assert.match(view.container.textContent ?? "", /details-word/u);
  } finally {
    view.unmount();
  }
});

test("a card that cannot open, or a request without a call, is left alone", () => {
  const view = mount(card({ toolId: "call_find_3", persistOpenKey: "find-reveal-3", canToggle: false }));
  try {
    let handled = true;
    act(() => {
      handled = requestConversationFindReveal({ rowId: 3, toolCallId: "call_find_3" });
    });
    assert.equal(handled, false);
    act(() => {
      handled = requestConversationFindReveal({ rowId: 3 });
    });
    assert.equal(handled, false);
  } finally {
    view.unmount();
  }
});

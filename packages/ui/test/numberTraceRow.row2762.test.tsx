// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --import ./packages/ui/test/assetStubLoader.mjs --test packages/ui/test/numberTraceRow.row2762.test.tsx
// specs/number-trace.md (row 2762): the real answer row of a grounded turn shows a number trace; a number
// that no source of the turn contains makes it "cannot certify", and hovering a number shows its source.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { TaskRowsProvider } from "../src/number-trace/TurnRowsContext.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { ConversationRowView } from "../src/v4/ConversationRowView.js";

const base = (rowId: number) => ({ rowId, turnId: "t1", createdAt: 1_000 + rowId, createdAtSeq: rowId });
const user = { ...base(1), kind: "userInput", origin: "realUser", text: "How many files are slow?" } as unknown as ConversationRow;
const grep = {
  ...base(2), kind: "toolCall", toolCallId: "c1", toolName: "Grep", status: "success", inputText: "",
  input: { pattern: "slow" }, output: { text: "src/a.ts: 42 matches\nsrc/b.ts: 3 matches" },
} as unknown as ConversationRow;
const answer = (text: string) => ({ ...base(3), kind: "assistantText", text, state: "complete" }) as unknown as ConversationRow;

async function mount(text: string, withTools = true, options: { followUp?: boolean; olderUnloaded?: boolean } = {}) {
  const followUp = [
    { ...base(4), turnId: "t2", kind: "userInput", origin: "realUser", text: "And what share of them is that?" },
    { ...base(5), turnId: "t2", kind: "assistantText", text, state: "complete" },
  ] as unknown as ConversationRow[];
  const rows = options.followUp
    ? [user, grep, answer("There are 42 matches."), ...followUp]
    : withTools ? [user, grep, answer(text)] : [user, answer(text)];
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <PlatformProvider platform={{} as never}>
      <ServiceProvider services={{} as never}>
        <TabStoreProvider>
          <OrvletIntlProvider>
            <TooltipProvider>
              <TaskRowsProvider rows={rows} olderHistoryUnloaded={options.olderUnloaded === true}>
                <ConversationRowView row={rows.at(-1)!} context={{ workspacePath: "/work" } as never} />
              </TaskRowsProvider>
            </TooltipProvider>
          </OrvletIntlProvider>
        </TabStoreProvider>
      </ServiceProvider>
      </PlatformProvider>,
    ),
  );
  return { container, root };
}

test("every number traces: the strip says so and lists the numbers", async () => {
  const { container, root } = await mount("There are 42 matches in a.ts and 3 in b.ts.");
  try {
    const strip = container.querySelector('[data-number-trace="verified"]');
    assert.ok(strip, container.innerHTML.slice(0, 400));
    assert.match(strip.textContent ?? "", /All 2 numbers trace to a source in this turn/u);
    assert.deepEqual([...strip.querySelectorAll("[data-number-trace-chip]")].map((chip) => chip.textContent), ["42", "3"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a number no source contains makes the answer 'cannot certify' and the chip says so", async () => {
  const { container, root } = await mount("There are 42 matches in a.ts and 17 in c.ts.");
  try {
    const strip = container.querySelector('[data-number-trace="cannot_certify"]');
    assert.ok(strip);
    assert.match(strip.textContent ?? "", /Cannot certify: 1 of 2 numbers are not in any source/u);
    const bad = strip.querySelector('[data-number-trace-traced="false"]')!;
    assert.equal(bad.textContent, "17");
    assert.match(bad.getAttribute("aria-label") ?? "", /not found in any source/u);
    const ok = strip.querySelector('[data-number-trace-traced="true"]')!;
    assert.match(ok.getAttribute("aria-label") ?? "", /traced to Grep slow/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("hovering a traced number shows its source record", async () => {
  const { container, root } = await mount("There are 42 matches.");
  try {
    const chip = container.querySelector<HTMLElement>('[data-number-trace-chip]')!;
    await act(async () => {
      chip.dispatchEvent(new testDom.window.MouseEvent("pointermove", { bubbles: true }));
      chip.focus();
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    const tip = testDom.window.document.querySelector("[data-number-trace-tooltip]");
    assert.ok(tip, "the source record opens on hover or focus");
    assert.match(tip.textContent ?? "", /Grep slow/u);
    assert.match(tip.textContent ?? "", /src\/a\.ts: 42 matches/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("an answer without tool results shows no trace", async () => {
  const { container, root } = await mount("There are 42 matches.", false);
  try {
    assert.equal(container.querySelector("[data-number-trace]"), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a follow-up turn without a tool call is checked against the tool results of earlier turns", async () => {
  const traced = await mount("That is 42 matches.", true, { followUp: true });
  try {
    const strips = [...traced.container.querySelectorAll("[data-number-trace]")];
    assert.equal(strips.at(-1)?.getAttribute("data-number-trace"), "verified", "42 is in the Grep result of turn 1");
  } finally {
    await act(async () => traced.root.unmount());
  }
  const derived = await mount("About 0.4% of them.", true, { followUp: true });
  try {
    const strip = [...derived.container.querySelectorAll("[data-number-trace]")].at(-1)!;
    assert.equal(strip.getAttribute("data-number-trace"), "cannot_certify", "a derived share is in no record");
    assert.equal(strip.querySelector('[data-number-trace-traced="false"]')?.textContent, "0.4%");
  } finally {
    await act(async () => derived.root.unmount());
  }
});

test("unloaded older history is said, so an absent number may only be cut off", async () => {
  const { container, root } = await mount("There are 42 matches in a.ts and 17 in c.ts.", true, { olderUnloaded: true });
  try {
    assert.match(container.querySelector("[data-number-trace]")?.textContent ?? "", /a source was cut short/u);
  } finally {
    await act(async () => root.unmount());
  }
});

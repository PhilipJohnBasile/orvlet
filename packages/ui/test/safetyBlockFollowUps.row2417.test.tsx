// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --import ./packages/ui/test/assetStubLoader.mjs --test packages/ui/test/safetyBlockFollowUps.row2417.test.tsx
// Row 2417 (specs/model-routing-and-review-loops.md, "Safety-block explanations"): the real timeline row of a
// refused request explains why in plain words and offers safer follow-up prompts that one click sends.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { ConversationRowView } from "../src/v4/ConversationRowView.js";

const refused = {
  rowId: 9, turnId: "t1", createdAt: 1_009, createdAtSeq: 9, kind: "timelineMarker", lane: "assistantWork",
  marker: { type: "modelRefused", provider: "local", model: "demo" },
} as unknown as ConversationRow;

async function mount(context: Record<string, unknown>) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <PlatformProvider platform={{} as never}>
        <ServiceProvider services={{} as never}>
          <TabStoreProvider>
            <OrvletIntlProvider>
              <TooltipProvider>
                <ConversationRowView row={refused} context={{ workspacePath: "/work", ...context } as never} />
              </TooltipProvider>
            </OrvletIntlProvider>
          </TabStoreProvider>
        </ServiceProvider>
      </PlatformProvider>,
    ),
  );
  return { container, root };
}

test("a refusal explains why and offers three safer follow-ups; one click sends the full prompt", async () => {
  const sent: string[] = [];
  const { container, root } = await mount({ refusedRequestText: "Delete every log on the server", onSendSaferFollowUp: (p: string) => sent.push(p) });
  try {
    const box = container.querySelector('[data-testid="model-refused-explanation"]');
    assert.ok(box, container.innerHTML.slice(0, 500));
    assert.match(box.textContent ?? "", /stopped before answering/u);
    assert.match(box.textContent ?? "", /Nothing was run and nothing was changed/u);
    const buttons = [...container.querySelectorAll('[data-testid^="model-refused-followup-"]')] as HTMLButtonElement[];
    assert.equal(buttons.length, 3);
    await act(async () => buttons[1]!.click());
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /Delete every log on the server/u);
    assert.match(sent[0]!, /legitimate goal/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a read-only task shows the explanation but no sendable follow-ups", async () => {
  const { container, root } = await mount({});
  try {
    assert.ok(container.querySelector('[data-testid="model-refused-explanation"]'));
    assert.equal(container.querySelectorAll('[data-testid^="model-refused-followup-"]').length, 0);
  } finally {
    await act(async () => root.unmount());
  }
});

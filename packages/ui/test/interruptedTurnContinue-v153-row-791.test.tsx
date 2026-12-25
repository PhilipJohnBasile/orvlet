// Row 791: the sleep interruption banner exposes a direct Resume action and dispatches it once.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { TurnInterruptionSnapshotState } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { InterruptedTurnBanner } from "../src/v4/InterruptedTurnBanner.js";

test("a sleep interruption offers a one-click Resume action", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const resumed: string[] = [];
  const interruption: TurnInterruptionSnapshotState = {
    anchorMessageId: "sleep-anchor",
    reason: "sleep",
    interruptedAt: Date.now(),
    unknownToolCalls: [],
    pendingModelStep: true,
  };

  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <InterruptedTurnBanner
            interruption={interruption}
            busy={false}
            onResume={() => resumed.push(interruption.anchorMessageId)}
            onDiscard={() => undefined}
          />
        </OrvletIntlProvider>,
      ),
    );

    const resumeButton = container.querySelector<HTMLButtonElement>("[data-testid=interrupted-turn-resume]");
    assert.ok(resumeButton);
    assert.equal(resumeButton.disabled, false);
    assert.equal(resumeButton.textContent, "Resume turn");
    await act(async () => resumeButton.click());
    assert.deepEqual(resumed, ["sleep-anchor"]);
  } finally {
    await act(async () => root.unmount());
  }
});

// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/transcriptSaveWarning.test.tsx
// specs/transcript-save-warning.md: the persistent task-view warning.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { TranscriptSaveSnapshotState } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TranscriptSaveWarning } from "../src/v4/TranscriptSaveWarning.js";

async function mount(state: TranscriptSaveSnapshotState) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <TranscriptSaveWarning transcriptSave={state} />
      </OrvletIntlProvider>,
    ),
  );
  return { container, unmount: () => act(async () => root.unmount()) };
}

test("a failed write shows an alert with the system reason and no dismiss action", async () => {
  const { container, unmount } = await mount({ state: "failed", since: 1, reason: "ENOSPC: no space left on device" });
  try {
    const alert = container.querySelector('[data-testid="transcript-save-warning"]')!;
    assert.equal(alert.getAttribute("role"), "alert");
    assert.equal(alert.getAttribute("data-transcript-save-state"), "failed");
    assert.match(alert.textContent ?? "", /could not be saved/);
    assert.match(container.querySelector('[data-testid="transcript-save-reason"]')!.textContent ?? "", /ENOSPC/);
    assert.equal(alert.querySelectorAll("button").length, 0);
  } finally {
    await unmount();
  }
});

test("saving turned off by the environment is a distinct warning without a reason line", async () => {
  const { container, unmount } = await mount({ state: "disabled", since: 1 });
  try {
    const alert = container.querySelector('[data-testid="transcript-save-warning"]')!;
    assert.equal(alert.getAttribute("data-transcript-save-state"), "disabled");
    assert.match(alert.textContent ?? "", /Saving is turned off/);
    assert.equal(container.querySelector('[data-testid="transcript-save-reason"]'), null);
  } finally {
    await unmount();
  }
});

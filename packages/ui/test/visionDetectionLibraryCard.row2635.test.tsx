// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/visionDetectionLibraryCard.row2635.test.tsx
// Row 2635: Model Library → Browse links to Settings → Media → Create for local RF-DETR
// detection/segmentation and surfaces honest upstream status for mlx-vlm SAM 3 conversion.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { addPendingSettingsSectionListener, type SettingsSectionId } from "../src/lib/settingsNavigation.js";
import { VisionDetectionCard } from "../src/settings/model-library/VisionDetectionCard.js";

test("Model Library VisionDetectionCard links to Media → Create for RF-DETR and discloses honest SAM 3 upstream status", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const navigated: SettingsSectionId[] = [];
  const off = addPendingSettingsSectionListener((section) => navigated.push(section));
  try {
    await act(async () => {
      root.render(React.createElement(VisionDetectionCard));
    });

    const card = container.querySelector('[data-testid="model-library-vision-detection-card"]');
    assert.ok(card, "VisionDetectionCard should render");
    assert.match(card.textContent ?? "", /RF-DETR Detection \(Base\) & Segmentation \(Small\)/u);
    assert.equal(
      container.querySelector('[data-testid="model-library-rfdetr-status"]')?.textContent,
      "Ready in Media → Create",
    );
    assert.equal(
      container.querySelector('[data-testid="model-library-sam3-status"]')?.textContent,
      "Upstream conversion pending",
    );
    assert.match(
      container.querySelector('[data-testid="model-library-sam3-status-entry"]')?.textContent ?? "",
      /mlx-vlm.*zero detections/u,
    );

    const openBtn = container.querySelector<HTMLButtonElement>('[data-testid="model-library-open-rfdetr"]');
    assert.ok(openBtn, "Open in Media → Create button should exist");
    await act(async () => {
      openBtn.click();
    });
    assert.deepEqual(navigated, ["media"]);
  } finally {
    off();
    await act(async () => root.unmount());
    container.remove();
  }
});

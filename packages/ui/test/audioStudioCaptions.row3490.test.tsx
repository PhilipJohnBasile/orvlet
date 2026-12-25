// Row 3490: AudioStudioCaptions uses the accessible Radix Select instead of
// raw <select> controls for the translation model and caption track.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/audioStudioCaptions.row3490.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { AudioStudioCaptions } from "../src/design-canvas/AudioStudioCaptions.js";
import type { ArtifactSidePaneTab } from "../src/artifacts/artifactSidePaneTab.js";

const SETTLE = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

const TAB: ArtifactSidePaneTab = {
  id: "tab-1",
  type: "artifact",
  workspaceKey: "/work/audio",
  workspacePath: "/work/audio",
  taskId: "task-1",
  target: { kind: "file", path: "/work/audio/song.wav", title: "song.wav" },
};

const studio = {
  call: async (request: { kind: string }) =>
    request.kind === "listCaptions"
      ? { kind: "captions", captions: [{ id: "cap-1", title: "Song", createdAt: "2026-12-20T10:00:00.000Z", state: "translated", sourceLanguage: "en", targetLanguage: "es", captions: 3 }] }
      : null,
  busy: false,
} as never;

test("row 3490: model and captions pickers are Radix Selects, not raw selects", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <PlatformProvider platform={{} as never}>
        <ServiceProvider services={{} as never}>
          <TabStoreProvider>
            <OrvletIntlProvider>
              <AudioStudioCaptions tab={TAB} studio={studio} routesVersion={null} />
            </OrvletIntlProvider>
          </TabStoreProvider>
        </ServiceProvider>
      </PlatformProvider>,
    );
  });
  await SETTLE();
  await SETTLE();
  // Radix renders one hidden, aria-hidden native select per Select as an
  // accessibility fallback; no user-facing raw <select> may remain.
  const visibleSelects = [...container.querySelectorAll("select")].filter((el) => el.getAttribute("aria-hidden") !== "true");
  assert.equal(visibleSelects.length, 0);
  assert.ok(container.querySelector('[data-testid="captions-model"]'), "model trigger present");
  assert.ok(container.querySelector('[data-testid="captions-select"]'), "captions trigger present");
  act(() => root.unmount());
});

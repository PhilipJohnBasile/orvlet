// Row 3490: AudioStudioSongs uses the accessible Radix Select instead of raw
// <select> controls for song, key, mode, meter, sections, tracks and routes.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/audioStudioSongs.row3490.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { AudioStudioSongs } from "../src/design-canvas/AudioStudioSongs.js";

const SETTLE = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

const studio = {
  call: async (request: { kind: string }) =>
    request.kind === "listSongs" ? { kind: "songs", songs: [{ id: "song-1", title: "Test song", rev: 1, exports: 0, invalid: false }] } : null,
  busy: false,
} as never;

test("row 3490: song picker is a Radix Select, not a raw select", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <PlatformProvider platform={{} as never}>
        <ServiceProvider services={{} as never}>
          <TabStoreProvider>
            <OrvletIntlProvider>
              <AudioStudioSongs studio={studio} routesVersion={null} />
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
  const trigger = container.querySelector('[data-testid="song-select"]');
  assert.ok(trigger, "song trigger present");
  assert.equal(trigger!.getAttribute("aria-label"), "Song");
  act(() => root.unmount());
});

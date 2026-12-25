// Row 3490: GameEngineBar uses the accessible Radix Select instead of raw
// <select> controls for target, project, profile, renderer and accessibility.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/gameEngineBar.row3490.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { GameEngineBar } from "../src/design-canvas/GameEngineBar.js";
import type { ArtifactSidePaneTab } from "../src/artifacts/artifactSidePaneTab.js";

const SETTLE = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

const TAB: ArtifactSidePaneTab = {
  id: "tab-1",
  type: "artifact",
  workspaceKey: "/work/game",
  workspacePath: "/work/game",
  taskId: "task-1",
  target: { kind: "file", path: "/work/game/game.json", title: "game.json" },
};

const services = {
  artifactService: {
    gameEngine: async (request: { request: { kind: string } }) =>
      request.request.kind === "status"
        ? { kind: "status", projects: [], toolchains: [] }
        : { kind: "status", projects: [], toolchains: [] },
  },
} as never;

test("row 3490: game target picker is a Radix Select, not a raw select", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <PlatformProvider platform={{} as never}>
        <ServiceProvider services={services}>
          <TabStoreProvider>
            <OrvletIntlProvider>
              <GameEngineBar tab={TAB} />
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
  const trigger = container.querySelector('[data-testid="game-engine-new-target"]');
  assert.ok(trigger, "target trigger present");
  assert.equal(trigger!.getAttribute("aria-label"), "Game target");
  act(() => root.unmount());
});

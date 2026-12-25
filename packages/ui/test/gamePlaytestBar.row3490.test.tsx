// Row 3490: GamePlaytestBar uses the accessible Radix Select instead of a raw
// <select> for choosing a playtest session.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/gamePlaytestBar.row3490.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { GamePlaytestSession } from "@orvlet/shared/game-playtest-service";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { GamePlaytestBar } from "../src/design-canvas/GamePlaytestBar.js";
import type { ArtifactSidePaneTab } from "../src/artifacts/artifactSidePaneTab.js";

const SETTLE = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

const SESSION: GamePlaytestSession = {
  id: "session-1",
  taskId: "task-1",
  workspace: "/work/game",
  projectRoot: "/work/game",
  createdAt: "2026-12-20T10:00:00.000Z",
  updatedAt: "2026-12-20T10:01:00.000Z",
  state: "no-defect",
  detail: "No defect observed",
  budget: { seconds: 20, inputEvents: 10, frames: 60, seed: 7, networkAllowed: false },
  runs: [],
};

const TAB: ArtifactSidePaneTab = {
  id: "tab-1",
  type: "artifact",
  workspaceKey: "/work/game",
  workspacePath: "/work/game",
  taskId: "task-1",
  target: { kind: "file", path: "/work/game/project.godot", title: "project.godot" },
};

const services = {
  artifactService: {
    gamePlaytest: async (request: { request: { kind: string } }) =>
      request.request.kind === "list"
        ? { kind: "sessions", sessions: [SESSION] }
        : { kind: "status", binary: { ok: false, detail: "Godot not found" }, supported: { godot: ["4.8+"], unity: [] } },
  },
} as never;

test("row 3490: playtest session picker is a Radix Select, not a raw select", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <PlatformProvider platform={{} as never}>
        <ServiceProvider services={services}>
          <TabStoreProvider>
            <OrvletIntlProvider>
              <GamePlaytestBar tab={TAB} />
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
  const trigger = container.querySelector('[data-testid="game-playtest-select"]');
  assert.ok(trigger, "playtest trigger present");
  assert.equal(trigger!.getAttribute("aria-label"), "Playtest");
  act(() => root.unmount());
});

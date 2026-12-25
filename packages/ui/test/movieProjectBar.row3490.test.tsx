// Row 3490: MovieProjectBar uses the accessible Radix Select instead of raw
// <select> controls for the movie, generator route and shot revision.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/movieProjectBar.row3490.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { MovieProjectBar } from "../src/design-canvas/MovieProjectBar.js";
import type { ArtifactSidePaneTab } from "../src/artifacts/artifactSidePaneTab.js";

const SETTLE = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

const TAB: ArtifactSidePaneTab = {
  id: "tab-1",
  type: "artifact",
  workspaceKey: "/work/movie",
  workspacePath: "/work/movie",
  taskId: "task-1",
  target: { kind: "file", path: "/work/movie/movie.json", title: "movie.json" },
};

const DETAIL = {
  movie: {
    schema: 1,
    id: "movie-1",
    title: "Test movie",
    rev: 1,
    createdAt: "2026-12-20T10:00:00Z",
    updatedAt: "2026-12-20T10:00:00Z",
    output: { width: 640, height: 360, fps: 24 },
    script: "",
    scenes: [
      {
        id: "scene-1",
        title: "Opening",
        shots: [
          {
            id: "shot-1",
            title: "Shot 1",
            prompt: "",
            durationSeconds: 4,
            referenceIds: [],
            revisions: [
              {
                id: "rev-1",
                createdAt: "2026-12-20T10:00:00Z",
                kind: "imported",
                path: "clip.mp4",
                sha256: "a".repeat(64),
                probe: { width: 640, height: 360, fps: 24, durationSeconds: 4, hasAudio: false },
                originalName: "clip.mp4",
              },
            ],
            activeRevisionId: "rev-1",
          },
        ],
      },
    ],
    references: [],
  },
  timeline: {
    shots: [{ shotId: "shot-1", sceneId: "scene-1", index: 0, title: "Shot 1", startSeconds: 0, endSeconds: 4, durationSeconds: 4, state: "ready", conform: [] }],
    scenes: [{ sceneId: "scene-1", startSeconds: 0, endSeconds: 4 }],
    totalSeconds: 4,
    ready: 1,
    gaps: 0,
    failed: 0,
    exceedsSingleClip: false,
    warnings: [],
  },
  routes: [
    { id: "route-1", label: "Local", kind: "local", maxClipSeconds: 10, available: true, note: "Local route" },
    { id: "route-2", label: "External", kind: "external", maxClipSeconds: 10, available: false, note: "Unavailable" },
  ],
  exports: [],
};

const services = {
  artifactService: {
    listMovieProjects: async () => [{ id: "movie-1", title: "Test movie", rev: 1, updatedAt: "2026-12-20T10:00:00Z", shots: 1, totalSeconds: 4 }],
    readMovieProject: async () => DETAIL,
    createMovieProject: async () => DETAIL,
  },
} as never;

test("row 3490: movie, route and revision pickers are Radix Selects, not raw selects", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <PlatformProvider platform={{} as never}>
        <ServiceProvider services={services}>
          <TabStoreProvider>
            <OrvletIntlProvider>
              <MovieProjectBar tab={TAB} />
            </OrvletIntlProvider>
          </TabStoreProvider>
        </ServiceProvider>
      </PlatformProvider>,
    );
  });
  await SETTLE();
  await SETTLE();
  await SETTLE();
  // Radix renders one hidden, aria-hidden native select per Select as an
  // accessibility fallback; no user-facing raw <select> may remain.
  const visibleSelects = [...container.querySelectorAll("select")].filter((el) => el.getAttribute("aria-hidden") !== "true");
  assert.equal(visibleSelects.length, 0);
  assert.ok(container.querySelector('[data-testid="movie-select"]'), "movie trigger present");
  assert.ok(container.querySelector('[data-testid="movie-route"]'), "route trigger present");
  assert.ok(container.querySelector('[data-testid="movie-shot-revision"]'), "revision trigger present");
  act(() => root.unmount());
});

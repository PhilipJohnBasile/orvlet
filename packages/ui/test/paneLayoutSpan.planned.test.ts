import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import {
  persistPaneLayout,
  readPersistedPaneLayout,
} from "../src/v4/paneLayoutPersistence.js";
import { V4_PRIMARY_PANE_ID, type PaneLayoutSnapshot } from "../src/v4/paneLayoutTree.js";

// Persistence contract for split-down width (specs/desktop-windows.md, "Split-down width"):
// a column split node may carry span: "full" so its bottom leaf can be projected across
// the conversation column and the docked side pane. The snapshot type, sanitizer and
// serializer carry the span (this file); the shell projection that renders it full-width
// is still pending, so no user-facing toggle exists yet. The span must never be satisfied
// with parallel layout state outside the pane-layout snapshot/persistence owner.
const storage = testDom.window.localStorage;
(globalThis as unknown as { localStorage: Storage }).localStorage = storage;
const KEY = "orvlet-v4-pane-layout:v2";

test.afterEach(() => storage.removeItem(KEY));

test("a persisted full-width span on a column split round-trips through sanitization", () => {
  storage.setItem(
    KEY,
    JSON.stringify({
      root: {
        type: "split",
        id: "n1",
        direction: "column",
        ratio: 0.6,
        span: "full",
        first: { type: "leaf", paneId: V4_PRIMARY_PANE_ID },
        second: { type: "leaf", paneId: "pane-1" },
      },
      panes: {
        "pane-1": { workspaceScope: { workspacePath: "/p" }, sessionId: "s1" },
      },
      focusedPaneId: "pane-1",
    }),
  );
  const restored = readPersistedPaneLayout();
  assert.ok(restored, "the layout itself is valid today");
  assert.equal(restored.root.type, "split");
  assert.equal(
    (restored.root as unknown as { span?: string }).span,
    "full",
    "the span survives sanitization instead of being dropped",
  );
});

test("an old v2 record without a span restores as pane-local, and persisting keeps the span", () => {
  const legacy: PaneLayoutSnapshot = {
    root: {
      type: "split",
      id: "n1",
      direction: "column",
      ratio: 0.5,
      first: { type: "leaf", paneId: V4_PRIMARY_PANE_ID },
      second: { type: "leaf", paneId: "pane-1" },
    },
    panes: { "pane-1": { workspaceScope: { workspacePath: "/p" }, sessionId: null } },
    focusedPaneId: V4_PRIMARY_PANE_ID,
  };
  persistPaneLayout(legacy);
  const written = JSON.parse(storage.getItem(KEY) ?? "{}") as { root: { span?: string } };
  assert.equal(written.root.span, undefined, "pane-local splits write no span (old readers stay compatible)");

  const full = {
    ...legacy,
    root: { ...legacy.root, span: "full" },
  } as unknown as PaneLayoutSnapshot;
  persistPaneLayout(full);
  const rewritten = JSON.parse(storage.getItem(KEY) ?? "{}") as { root: { span?: string } };
  assert.equal(rewritten.root.span, "full", "persisting a full-width split writes its span");
});

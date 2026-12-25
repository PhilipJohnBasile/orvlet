// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/edgeRail.row2122.test.tsx
// Edge rail that mirrors the side pane's groups (specs/side-pane-layout.md "Edge rail", ledger row 2122).
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SidePaneEdgeRail } from "../src/app-shell/SidePaneEdgeRail.js";
import { buildRailClusters, railClickAction, useEdgeRailStore } from "../src/lib/edgeRail.js";

const groups = [
  { region: "upper", activeTabId: "git", tabs: [{ id: "git", title: "Changes" }, { id: "browser:1", title: "Browser" }] },
  { region: "lower", activeTabId: "missing", tabs: [{ id: "term", title: "Terminal" }, { id: "files", title: "Files" }] },
  { region: "third", activeTabId: "x", tabs: [] },
];

test("clusters per open group with hairlines, exactly one pressed icon each, empty groups skipped", () => {
  const clusters = buildRailClusters(groups);
  assert.deepEqual(clusters.map((cluster) => cluster.region), ["upper", "lower"]);
  assert.deepEqual(clusters.map((cluster) => cluster.hairlineBefore), [false, true]);
  for (const cluster of clusters) assert.equal(cluster.items.filter((item) => item.pressed).length, 1);
  assert.equal(clusters[0]!.items.find((item) => item.pressed)?.tabId, "git");
  assert.equal(clusters[1]!.items.find((item) => item.pressed)?.tabId, "term", "falls back to the first tab");
  assert.deepEqual(buildRailClusters([]), []);
});

test("clicking the pressed icon folds its group; another icon activates its tool", () => {
  const [upper] = buildRailClusters(groups);
  assert.deepEqual(railClickAction(upper!, "git"), { kind: "fold", region: "upper" });
  assert.deepEqual(railClickAction(upper!, "browser:1"), { kind: "activate", tabId: "browser:1" });
  assert.equal(railClickAction(upper!, "nope"), null);
});

test("the rail renders a pressed button per group, grouped, on the dock side", () => {
  const clusters = buildRailClusters(groups.slice(0, 2));
  const tabs = new Map<string, never>([
    ["git", { id: "git", type: "git" } as never],
    ["browser:1", { id: "browser:1", type: "browser", title: "B", url: "https://example.com" } as never],
    ["term", { id: "term", type: "terminal" } as never],
    ["files", { id: "files", type: "code-viewer", source: { type: "file", title: "a", path: "/a" }, sourceKey: null } as never],
  ]);
  const html = renderToStaticMarkup(
    createElement(SidePaneEdgeRail, { clusters, tabsById: tabs, dock: "right", onActivate: () => {}, onFold: () => {} }),
  );
  assert.equal(html.match(/aria-pressed="true"/g)?.length, 2);
  assert.equal(html.match(/aria-pressed="false"/g)?.length, 2);
  assert.equal(html.match(/data-rail-cluster=/g)?.length, 2);
  assert.match(html, /data-side-pane-edge-rail="right"/);
  assert.match(html, /press to fold/);
  assert.equal(renderToStaticMarkup(createElement(SidePaneEdgeRail, { clusters: [], tabsById: new Map(), dock: "left", onActivate: () => {}, onFold: () => {} })), "");
});

test("the rail is off by default and the preference toggles without storage", () => {
  assert.equal(useEdgeRailStore.getState().enabled, false);
  useEdgeRailStore.getState().setEnabled(true);
  assert.equal(useEdgeRailStore.getState().enabled, true);
  useEdgeRailStore.getState().setEnabled(false);
});

import { testDom } from "./domGlobals.js";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { EdgeRail } from "../src/app-shell/EdgeRail.js";

const clusters = buildRailClusters([
  { region: "one", activeTabId: "a", tabs: [{ id: "a", title: "A" }, { id: "b", title: "B" }] },
  { region: "two", activeTabId: "c", tabs: [{ id: "c", title: "C" }] },
]);

function dragEvent(type: string, data: Record<string, string>) {
  const event = new testDom.window.Event(type, { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown };
  const store = { ...data };
  event.dataTransfer = {
    types: Object.keys(store),
    getData: (key: string) => store[key] ?? "",
    setData: (key: string, value: string) => void (store[key] = value),
    effectAllowed: "",
    dropEffect: "",
  };
  return event;
}

test("the bottom rail is horizontal; every edge names itself", () => {
  for (const edge of ["left", "right", "bottom"] as const) {
    const html = renderToStaticMarkup(
      createElement(EdgeRail, { edge, label: "Rail", clusters, renderIcon: () => null, onActivate: () => {}, onFold: () => {} }),
    );
    assert.match(html, new RegExp(`data-edge-rail="${edge}"`));
    assert.match(html, edge === "bottom" ? /aria-orientation="horizontal"/ : /aria-orientation="vertical"/);
    assert.equal(html.match(/aria-pressed="true"/g)?.length, 2, "one pressed icon per pane");
    assert.doesNotMatch(html, /data-rail-boundary/, "no boundaries without a create handler");
  }
});

test("dropping an icon on a boundary creates a pane after that cluster; other drags are ignored", async () => {
  const created: Array<[string, string]> = [];
  const root = createRoot(testDom.window.document.getElementById("root")!);
  await act(async () =>
    root.render(
      <EdgeRail
        edge="right"
        label="Rail"
        clusters={clusters}
        renderIcon={() => null}
        onActivate={() => {}}
        onFold={() => {}}
        onCreatePane={(itemId, after) => created.push([itemId, after])}
      />,
    ),
  );
  const doc = testDom.window.document;
  const boundaries = [...doc.querySelectorAll<HTMLElement>("[data-rail-boundary]")];
  assert.deepEqual(boundaries.map((node) => node.dataset.railBoundary), ["one", "two"], "a boundary follows each cluster");
  const item = doc.querySelector<HTMLElement>('[data-rail-item="b"]')!;
  assert.equal(item.getAttribute("draggable"), "true");
  const data: Record<string, string> = {};
  await act(async () => {
    const start = dragEvent("dragstart", data);
    item.dispatchEvent(start);
    Object.assign(data, { "application/x-orvlet-rail-item": "b" });
  });
  await act(async () => {
    boundaries[0]!.dispatchEvent(dragEvent("dragover", data));
  });
  assert.equal(boundaries[0]!.dataset.dropActive, "true", "the boundary lights up under the drag");
  await act(async () => {
    boundaries[0]!.dispatchEvent(dragEvent("drop", data));
  });
  assert.deepEqual(created, [["b", "one"]]);
  await act(async () => {
    boundaries[1]!.dispatchEvent(dragEvent("drop", { text: "not ours" }));
  });
  assert.equal(created.length, 1, "a drop that is not a rail icon creates nothing");
  await act(async () => root.unmount());
});

import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  resolveSidePaneGroupGeometry,
  sidePaneGroupBarStyle,
  sidePaneGroupContentStyle,
  SidePaneGroupBar,
  SidePaneGroupDivider,
  type SidePaneGroupRect,
} from "../src/app-shell/SidePaneGroupChrome.js";
import { parseSidePaneRegionDropId } from "../src/app-shell/SidePaneRegionChrome.js";
import type { SidePaneGroupNode } from "../src/lib/sidePaneRegions.js";

const grid: SidePaneGroupNode = {
  type: "split",
  id: "columns",
  direction: "horizontal",
  ratio: 0.5,
  first: {
    type: "split",
    id: "left",
    direction: "vertical",
    ratio: 0.5,
    first: { type: "leaf", region: "upper" },
    second: { type: "leaf", region: "third" },
  },
  second: {
    type: "split",
    id: "right",
    direction: "vertical",
    ratio: 0.5,
    first: { type: "leaf", region: "lower" },
    second: { type: "leaf", region: "fourth" },
  },
};
function pixels(rect: SidePaneGroupRect, width: number, height: number) {
  const at = (value: { percent: number; px: number }, size: number) =>
    (value.percent * size) / 100 + value.px;
  return {
    x: at(rect.x, width),
    y: at(rect.y, height),
    width: at(rect.width, width),
    height: at(rect.height, height),
  };
}

test("four-group geometry keeps every leaf and divider disjoint in main and narrow side widths", () => {
  for (const [width, height] of [
    [1200, 800],
    [640, 500],
    [320, 300],
  ]) {
    const geometry = resolveSidePaneGroupGeometry(grid);
    const rectangles = [...geometry.groups.values()].map((rect) => pixels(rect, width!, height!));
    assert.equal(rectangles.length, 4);
    assert.equal(geometry.dividers.length, 3);
    for (const [index, rect] of rectangles.entries()) {
      assert.ok(rect.x >= 0 && rect.y >= 0 && rect.width > 0 && rect.height >= 40);
      assert.ok(rect.x + rect.width <= width! && rect.y + rect.height <= height!);
      for (const other of rectangles.slice(index + 1)) {
        assert.ok(
          rect.x + rect.width <= other.x ||
            other.x + other.width <= rect.x ||
            rect.y + rect.height <= other.y ||
            other.y + other.height <= rect.y,
        );
      }
    }
    for (const divider of geometry.dividers) {
      const d = pixels(divider.rect, width!, height!);
      for (const rect of rectangles) {
        assert.ok(
          rect.x + rect.width <= d.x ||
            d.x + d.width <= rect.x ||
            rect.y + rect.height <= d.y ||
            d.y + d.height <= rect.y,
        );
      }
    }
    for (const rect of geometry.groups.values()) {
      assert.equal(sidePaneGroupBarStyle(rect).left, sidePaneGroupContentStyle(rect).left);
      assert.match(String(sidePaneGroupContentStyle(rect).height), /max\(0px/);
      assert.match(String(sidePaneGroupContentStyle(rect).top), /min\(40px/);
    }
  }
});

test("resizing a nested subtree leaves sibling geometry unchanged; a surviving non-upper leaf fills its area", () => {
  const before = resolveSidePaneGroupGeometry(grid);
  const after = resolveSidePaneGroupGeometry(grid, { id: "right", ratio: 0.7 });
  assert.deepEqual(before.groups.get("upper"), after.groups.get("upper"));
  assert.deepEqual(before.groups.get("third"), after.groups.get("third"));
  assert.notDeepEqual(before.groups.get("fourth"), after.groups.get("fourth"));
  assert.deepEqual(
    pixels(
      resolveSidePaneGroupGeometry({ type: "leaf", region: "fourth" }).groups.get("fourth")!,
      300,
      400,
    ),
    { x: 0, y: 0, width: 300, height: 400 },
  );
  assert.equal(parseSidePaneRegionDropId("side-pane-region:third"), "third");
  assert.equal(parseSidePaneRegionDropId("side-pane-region:fourth"), "fourth");
  assert.equal(parseSidePaneRegionDropId("side-pane-region:fifth"), null);
});

test("local split and close controls call the clicked group and enforce the four-group limit", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const events: string[] = [];
  const render = (canSplit: boolean) =>
    root.render(
      <SidePaneGroupBar
        region="third"
        index={2}
        style={{}}
        focused
        canSplit={canSplit}
        onFocus={(region) => events.push(`focus:${region}`)}
        onSplit={(direction, region) => events.push(`${direction}:${region}`)}
        onClose={(region) => events.push(`close:${region}`)}
      >
        <button>file.ts</button>
      </SidePaneGroupBar>,
    );
  try {
    await act(async () => render(true));
    const right = container.querySelector<HTMLButtonElement>('[aria-label="Split right"]')!;
    await act(async () => right.focus());
    assert.equal(document.activeElement, right);
    assert.deepEqual(events, ["focus:third"]);
    await act(async () => right.click());
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Split down"]')!.click(),
    );
    assert.deepEqual(events.slice(-2), ["horizontal:third", "vertical:third"]);
    await act(async () => render(false));
    for (const button of container.querySelectorAll<HTMLButtonElement>('[aria-label^="Split"]')) {
      assert.equal(button.disabled, true);
      assert.equal(button.title, "Maximum of four groups");
    }
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Close group"]')!.click(),
    );
    assert.equal(events.at(-1), "close:third");
    assert.match(container.querySelector('[role="toolbar"]')!.className, /overflow-x-auto/);
  } finally {
    await act(async () => root.unmount());
  }
});

test("nested dividers use their own subtree bounds, retain click focus and resize with matching keys", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const geometry = resolveSidePaneGroupGeometry(grid).dividers.find((d) => d.id === "right")!;
  const containerRef = {
    current: {
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 1000, height: 600 }),
    } as HTMLElement,
  };
  const commits: { id: string; ratio: number }[] = [];
  const previews: ({ id: string; ratio: number } | null)[] = [];
  const pointer = (type: string, x: number, y: number) => {
    const event = new testDom.window.Event(type, { bubbles: true });
    Object.assign(event, { button: 0, pointerId: 1, clientX: x, clientY: y });
    return event;
  };
  try {
    await act(async () =>
      root.render(
        <SidePaneGroupDivider
          geometry={geometry}
          containerRef={containerRef}
          onPreview={(v) => previews.push(v)}
          onCommit={(id, ratio) => commits.push({ id, ratio })}
        />,
      ),
    );
    const divider = container.querySelector<HTMLElement>('[role="separator"]')!;
    assert.equal(divider.getAttribute("aria-orientation"), "horizontal");
    await act(async () => divider.dispatchEvent(pointer("pointerdown", 750, 320)));
    assert.equal(document.activeElement, divider);
    await act(async () => divider.dispatchEvent(pointer("pointermove", 750, 440)));
    await act(async () => divider.dispatchEvent(pointer("pointerup", 750, 440)));
    assert.deepEqual(commits.at(-1), { id: "right", ratio: 0.7 });
    assert.deepEqual(previews.slice(-2), [{ id: "right", ratio: 0.7 }, null]);
    for (const [key, ratio] of [
      ["ArrowUp", 0.45],
      ["ArrowDown", 0.55],
      // Home and End go to the limits: 20-80%, tightened so that neither group drops under 140px (parent 600px).
      ["Home", 140 / 600],
      ["End", 1 - 140 / 600],
    ] as const) {
      await act(async () =>
        divider.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key, bubbles: true })),
      );
      assert.deepEqual(commits.at(-1), { id: "right", ratio });
    }
    const before = commits.length;
    await act(async () =>
      divider.dispatchEvent(
        new testDom.window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
      ),
    );
    assert.equal(commits.length, before);
  } finally {
    await act(async () => root.unmount());
  }
});

test("same-axis nested splits partition the remaining subtree without extending beyond narrow bounds", () => {
  const columns: SidePaneGroupNode = {
    type: "split",
    id: "one",
    direction: "horizontal",
    ratio: 0.5,
    first: { type: "leaf", region: "upper" },
    second: {
      type: "split",
      id: "two",
      direction: "horizontal",
      ratio: 0.5,
      first: { type: "leaf", region: "lower" },
      second: {
        type: "split",
        id: "three",
        direction: "horizontal",
        ratio: 0.5,
        first: { type: "leaf", region: "third" },
        second: { type: "leaf", region: "fourth" },
      },
    },
  };
  const geometry = resolveSidePaneGroupGeometry(columns);
  const rects = [...geometry.groups.values()].map((rect) => pixels(rect, 320, 200));
  assert.deepEqual(
    rects.map((rect) => rect.width),
    [158, 77, 36.5, 36.5],
  );
  assert.equal(rects.at(-1)!.x + rects.at(-1)!.width, 320);
  const third = geometry.dividers.find((divider) => divider.id === "three")!;
  assert.equal(pixels(third.parent, 320, 200).width, 77);
  const resized = resolveSidePaneGroupGeometry(columns, { id: "three", ratio: 0.8 });
  assert.deepEqual(resized.groups.get("upper"), geometry.groups.get("upper"));
  assert.deepEqual(resized.groups.get("lower"), geometry.groups.get("lower"));
});

test("local group tab strips retain the real tabs keyboard context inside their toolbar", async () => {
  const { Tabs, TabsList, TabsTrigger } = await import("../src/components/ui/tabs.js");
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const selected: string[] = [];
  try {
    await act(async () =>
      root.render(
        <Tabs defaultValue="a" onValueChange={(value) => selected.push(value)}>
          <SidePaneGroupBar region="fourth" index={3} style={{}} focused canSplit={false}>
            <TabsList aria-label="Group 4 tabs">
              <TabsTrigger value="a">a.ts</TabsTrigger>
              <TabsTrigger value="b">b.ts</TabsTrigger>
            </TabsList>
          </SidePaneGroupBar>
        </Tabs>,
      ),
    );
    const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    assert.equal(tabs.length, 2);
    await act(async () => tabs[1]!.focus());
    assert.equal(document.activeElement, tabs[1]);
    assert.equal(selected.at(-1), "b");
    assert.equal(tabs[1]!.getAttribute("aria-selected"), "true");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a narrow group never lets its strip extend past its own box, and its split actions have a labeled menu", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <SidePaneGroupBar region="third" index={2} style={{}} focused canSplit onSplit={() => undefined} onClose={() => undefined}>
          <button>file.ts</button>
        </SidePaneGroupBar>,
      ),
    );
    const bar = container.querySelector<HTMLElement>('[data-side-pane-group-bar="third"]')!;
    assert.ok(bar.className.includes("@container/group"), "the bar is the container its own controls query");
    const inner = bar.firstElementChild as HTMLElement;
    assert.equal(inner.className.includes("min-w-32"), false, "no fixed minimum width: the drop area stays inside the group's visible box");
    assert.ok(inner.className.includes("min-w-0"));
    const menu = container.querySelector<HTMLElement>('[data-testid="side-pane-group-actions-third"]');
    assert.ok(menu, "below 110px the split actions live in a labeled menu");
    assert.equal(menu.getAttribute("aria-label"), "Group actions");
    assert.ok(container.querySelector('[aria-label="Split right"]')?.closest('[class*="@max-[110px]/group:hidden"]'), "the icons hide in that narrow state");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a divider never leaves a group narrower than 140px when the parent can hold two", async () => {
  const { clampGroupRatioToMinPx, SIDE_PANE_GROUP_MIN_PX } = await import("../src/app-shell/SidePaneGroupChrome.js");
  assert.equal(SIDE_PANE_GROUP_MIN_PX, 140);
  // 332px pane: each side keeps at least 140px, so 90% commits at 1 - 140/332.
  assert.ok(Math.abs(clampGroupRatioToMinPx(0.9, 332) - (1 - 140 / 332)) < 1e-9);
  assert.ok(Math.abs(clampGroupRatioToMinPx(0.05, 332) - 140 / 332) < 1e-9);
  assert.equal(clampGroupRatioToMinPx(0.5, 332), 0.5);
  // A wide parent keeps the plain 20-80% bounds; a parent too small for two groups keeps them as well.
  assert.equal(clampGroupRatioToMinPx(0.9, 1000), 0.8);
  assert.equal(clampGroupRatioToMinPx(0.9, 200), 0.8);
});

test("a stored ratio of 0.95 at a 332px pane renders with 140px for the small group and the stored value is untouched", () => {
  const tree: SidePaneGroupNode = {
    type: "split",
    id: "columns",
    direction: "horizontal",
    ratio: 0.95,
    first: { type: "leaf", region: "upper" },
    second: { type: "leaf", region: "third" },
  };
  const narrow = resolveSidePaneGroupGeometry(tree, null, { width: 332, height: 800 });
  const third = pixels(narrow.groups.get("third")!, 332, 800);
  const upper = pixels(narrow.groups.get("upper")!, 332, 800);
  assert.ok(Math.abs(narrow.dividers[0]!.ratio - (1 - 140 / 332)) < 1e-9, "the effective ratio keeps 140px for the small group");
  assert.ok(third.width >= 140 - 2 - 1e-6 && upper.width >= 140 - 2 - 1e-6, `both groups keep the minimum (${upper.width} / ${third.width})`);
  assert.equal(tree.ratio, 0.95, "the stored ratio is untouched");
  // A wider pane renders the stored ratio (bounded to 80% by the store's limits); no size means no px clamp.
  assert.equal(resolveSidePaneGroupGeometry(tree, null, { width: 1000, height: 800 }).dividers[0]!.ratio, 0.8);
  assert.equal(resolveSidePaneGroupGeometry(tree).dividers[0]!.ratio, 0.8);
  // A pane that cannot hold two minimum groups keeps the plain bounds.
  assert.equal(resolveSidePaneGroupGeometry(tree, null, { width: 200, height: 800 }).dividers[0]!.ratio, 0.8);
  // Widening the pane again restores the layout from the unchanged stored value.
  assert.ok(Math.abs(resolveSidePaneGroupGeometry(tree, null, { width: 332, height: 800 }).dividers[0]!.ratio - (1 - 140 / 332)) < 1e-9);
});

import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  SidePaneRegionDivider,
  SidePaneEmptyRegion,
  sidePaneLowerBarStyle,
  sidePaneRegionContentStyle,
} from "../src/app-shell/SidePaneRegionChrome.js";
import {
  DEFAULT_SIDE_PANE_REGION_LAYOUT,
  readStoredSidePaneRegionLayout,
  sanitizeSidePaneRegionLayout,
  writeStoredSidePaneRegionLayout,
} from "../src/lib/sidePaneRegionLayoutStore.js";

test("empty group actions accept keyboard focus and select their destination before opening", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const events: string[] = [];
  try {
    await act(async () =>
      root.render(
        <SidePaneEmptyRegion
          region="lower"
          style={{}}
          onFocusRegion={(region) => events.push(`focus:${region}`)}
          actions={[
            { id: "files", label: "Open files", icon: null, onOpen: () => events.push("files") },
            {
              id: "terminal",
              label: "Terminal",
              icon: null,
              onOpen: () => events.push("terminal"),
            },
          ]}
        />,
      ),
    );
    assert.deepEqual(events, [], "rendering the chooser creates no file or process");
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>("button"));
    assert.deepEqual(
      buttons.map((button) => button.textContent),
      ["Open files", "Terminal"],
    );
    for (const [index, label] of ["files", "terminal"].entries()) {
      events.length = 0;
      const button = buttons[index]!;
      assert.equal(button.tabIndex, 0);
      await act(async () => button.focus());
      assert.equal(document.activeElement, button);
      assert.deepEqual(events, ["focus:lower"]);
      events.length = 0;
      await act(async () => button.click());
      assert.deepEqual(events, ["focus:lower", label]);
    }
  } finally {
    await act(async () => root.unmount());
  }
});

test("old layouts stay stacked and both directions round trip without resetting other preferences", () => {
  assert.equal(sanitizeSidePaneRegionLayout({ version: 1, dock: "left" }).direction, "vertical");
  assert.equal(
    sanitizeSidePaneRegionLayout({ version: 1, direction: "invalid" }).direction,
    "vertical",
  );
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
  for (const direction of ["horizontal", "vertical"] as const) {
    const layout = {
      ...DEFAULT_SIDE_PANE_REGION_LAYOUT,
      dock: "left" as const,
      direction,
      lowerRatio: 0.35,
      lowerKinds: ["terminal" as const],
      suggestionOffered: true,
    };
    writeStoredSidePaneRegionLayout(layout, storage);
    assert.deepEqual(readStoredSidePaneRegionLayout(storage), layout);
  }
});

test("both group axes reserve their tab bar and divider without overlapping content", () => {
  const upper = sidePaneRegionContentStyle("upper", 0.4, "horizontal");
  const lower = sidePaneRegionContentStyle("lower", 0.4, "horizontal");
  const bar = sidePaneLowerBarStyle(0.4, "horizontal");
  assert.equal(upper.width, "calc(60% - 2px)");
  assert.equal(lower.left, "calc(60% + 2px)");
  assert.equal(lower.width, "calc(40% - 2px)");
  assert.equal(lower.top, bar.height);
  assert.equal(bar.top, 0);
  assert.equal(sidePaneRegionContentStyle("upper", 0.4, "vertical").height, "calc(60% - 2px)");
  assert.equal(sidePaneRegionContentStyle("lower", 0.4, "vertical").top, "calc(60% + 42px)");
});

test("real dividers resize the correct axis by pointer and keyboard with bounded ratios", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const geometry = {
    width: 1000,
    height: 500,
    left: 10,
    top: 20,
    right: 1010,
    bottom: 520,
  } as DOMRect;
  const containerRef = { current: { getBoundingClientRect: () => geometry } as HTMLElement };
  const commits: number[] = [],
    previews: (number | null)[] = [];
  const pointer = (type: string, x: number, y: number) => {
    const event = new testDom.window.Event(type, { bubbles: true });
    Object.assign(event, { button: 0, pointerId: 1, clientX: x, clientY: y });
    return event;
  };
  try {
    for (const direction of ["horizontal", "vertical"] as const) {
      commits.length = 0;
      previews.length = 0;
      await act(async () =>
        root.render(
          <SidePaneRegionDivider
            direction={direction}
            lowerRatio={0.5}
            label="Resize groups"
            containerRef={containerRef}
            onRatioPreview={(value) => previews.push(value)}
            onRatioCommit={(value) => commits.push(value)}
          />,
        ),
      );
      const divider = container.querySelector<HTMLElement>('[role="separator"]')!;
      assert.equal(
        divider.getAttribute("aria-orientation"),
        direction === "horizontal" ? "vertical" : "horizontal",
      );
      assert.equal(divider.tabIndex, 0);
      const key = direction === "horizontal" ? "ArrowLeft" : "ArrowUp";
      await act(async () =>
        divider.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key, bubbles: true })),
      );
      assert.equal(commits.at(-1), 0.55);
      await act(async () =>
        divider.dispatchEvent(
          new testDom.window.KeyboardEvent("keydown", { key: "End", bubbles: true }),
        ),
      );
      assert.equal(commits.at(-1), 0.2);
      await act(async () => divider.dispatchEvent(pointer("pointerdown", 510, 270)));
      assert.equal(document.activeElement, divider, "clicking the divider enables arrow-key resizing");
      await act(async () => divider.dispatchEvent(pointer("pointermove", 610, 320)));
      await act(async () => divider.dispatchEvent(pointer("pointerup", 610, 320)));
      assert.equal(commits.at(-1), 0.4, "pointer uses width/X for columns and height/Y for rows");
      assert.deepEqual(previews.slice(-2), [0.4, null]);
    }
  } finally {
    await act(async () => root.unmount());
  }
});

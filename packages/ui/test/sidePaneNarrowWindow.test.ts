// specs/side-pane-layout.md, "Default width" and "Narrow windows".
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sidePaneNarrowWindow.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveSidePaneAutoCollapseAction,
  resolveSidePaneDefaultExpandedWidthPx,
} from "../src/app-shell/sidePaneLayout.js";

test("the first-opened side pane leaves the conversation room instead of a fixed 45%", () => {
  assert.equal(resolveSidePaneDefaultExpandedWidthPx(0), null);
  assert.equal(resolveSidePaneDefaultExpandedWidthPx(Number.NaN), null);
  // 1440 window with the sidebar: 45% of 1176 still leaves the conversation over 600 px.
  assert.equal(resolveSidePaneDefaultExpandedWidthPx(1176), 529);
  // 1180 window with the sidebar: the pane shrinks to 320 px so the conversation keeps ~600 px.
  assert.equal(resolveSidePaneDefaultExpandedWidthPx(916), 320);
  // 900 window with the sidebar: 45% is narrower than 320 px, so 45% wins.
  assert.equal(resolveSidePaneDefaultExpandedWidthPx(636), 286);
  // Never below the pane's own 240 px minimum.
  assert.equal(resolveSidePaneDefaultExpandedWidthPx(400), 240);
});

const base = {
  sidePaneAutoCollapsed: false,
  collapsedSidePaneRatio: 0,
  isSidebarVisible: true,
  sidebarFreedWidthPx: 264,
  thresholdPx: 480,
};

test("a narrow conversation hides the sidebar first when that gives it enough room", () => {
  // 900 window: body 636, pane 35% open; hiding the 264 px sidebar gives the conversation ~585 px.
  assert.equal(
    resolveSidePaneAutoCollapseAction({ ...base, conversationWidthPx: 413, sidePaneWidthPx: 223, isSidePaneOpen: true }),
    "collapse-sidebar",
  );
  // With the sidebar already hidden the pane closes.
  assert.equal(
    resolveSidePaneAutoCollapseAction({
      ...base,
      conversationWidthPx: 300,
      sidePaneWidthPx: 300,
      isSidePaneOpen: true,
      isSidebarVisible: false,
    }),
    "collapse-side-pane",
  );
  // Hiding the sidebar would not be enough: the pane closes.
  assert.equal(
    resolveSidePaneAutoCollapseAction({ ...base, conversationWidthPx: 200, sidePaneWidthPx: 400, isSidePaneOpen: true }),
    "collapse-side-pane",
  );
  assert.equal(
    resolveSidePaneAutoCollapseAction({ ...base, conversationWidthPx: 600, sidePaneWidthPx: 400, isSidePaneOpen: true }),
    "none",
  );
});

test("only a pane the rule closed re-opens, with hysteresis", () => {
  const closed = { ...base, sidePaneWidthPx: 0, isSidePaneOpen: false, collapsedSidePaneRatio: 0.4 };
  assert.equal(
    resolveSidePaneAutoCollapseAction({ ...closed, conversationWidthPx: 1176 }),
    "none",
    "a pane the user closed stays closed",
  );
  assert.equal(
    resolveSidePaneAutoCollapseAction({ ...closed, sidePaneAutoCollapsed: true, conversationWidthPx: 1176 }),
    "reopen-side-pane",
  );
  // 0.6 * 860 = 516 < 480 + 48: still too narrow.
  assert.equal(
    resolveSidePaneAutoCollapseAction({ ...closed, sidePaneAutoCollapsed: true, conversationWidthPx: 860 }),
    "none",
  );
});

// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/paneMenuLabels.row2119.test.ts
// Pane menus named by contents (specs/side-pane-layout.md "Menu naming", ledger row 2119).
import assert from "node:assert/strict";
import test from "node:test";
import {
  MOVE_TO_RIGHT_PANE_LABEL,
  OPEN_IN_RIGHT_PANE_LABEL,
  joinGroupTitle,
  paneContentsSummary,
  paneMenuLabel,
} from "../src/lib/paneMenuLabels.js";

test("up to three names are listed, then +N, and empty panes say so", () => {
  assert.equal(paneMenuLabel("Move to right pane", ["Changes", "Review"]), "Move to right pane (Changes, Review)");
  assert.equal(paneContentsSummary(["A", "B", "C"]), "A, B, C");
  assert.equal(paneContentsSummary(["A", "B", "C", "D", "E"]), "A, B, C +2");
  assert.equal(paneMenuLabel("Move to group 2", []), "Move to group 2 (empty)");
  assert.equal(paneContentsSummary(["  ", ""]), "empty");
});

test("names are whitespace-normalized and never expose ids", () => {
  assert.equal(paneContentsSummary(["Run   and\nDebug", " Files "]), "Run and Debug, Files");
  assert.equal(paneMenuLabel("Move to group 1", ["Terminal"]), "Move to group 1 (Terminal)");
});

test("conversation split items name the new, empty pane they create", () => {
  assert.equal(MOVE_TO_RIGHT_PANE_LABEL, "Move to right pane (empty)");
  assert.equal(OPEN_IN_RIGHT_PANE_LABEL, "Open in right pane (empty)");
});

test("closing a group names the group that receives its tabs: the next one, or the previous for the last", () => {
  const groups = [["Files", "Changes"], ["Review"], []];
  assert.equal(joinGroupTitle(groups, 0), "Close group and keep its tabs in group 2 (Review)");
  assert.equal(joinGroupTitle(groups, 1), "Close group and keep its tabs in group 3 (empty)");
  assert.equal(joinGroupTitle(groups, 2), "Close group and keep its tabs in group 2 (Review)");
  assert.equal(joinGroupTitle([["Only"]], 0), undefined);
  assert.equal(joinGroupTitle(groups, 9), undefined);
});

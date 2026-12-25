// Run with: pnpm exec tsx --test packages/services/src/terminal/tmuxControlLayout.row2446.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { parseTmuxLayout, windowsToCloseAfterLayout } from "./tmuxControlLayout.js";

test("a well-formed layout yields every pane", () => {
  const r = parseTmuxLayout("bb62,159x48,0,0{79x48,0,0,0,79x48,80,0,1}");
  assert.deepEqual(r.panes.map((p) => p.id), [0, 1]);
  assert.equal(r.degraded.length, 0);
});

test("zero-sized and oversized panes degrade alone", () => {
  const r = parseTmuxLayout("bb62,159x48,0,0{0x48,0,0,0,79x0,80,0,1,99999x5,0,0,2,40x10,0,0,3}");
  assert.deepEqual(r.panes.map((p) => p.id), [3]);
  assert.deepEqual(r.degraded.map((d) => d.id).sort(), [0, 1, 2]);
  assert.deepEqual(windowsToCloseAfterLayout(r), []);
});

test("hostile text never throws and closes nothing", () => {
  for (const text of ["", "\u001b[2J;;;", "{{{{", "x".repeat(50_000), "1x1,1,1,-1", "bb62,9999999999999999999x1,0,0,0"]) {
    const r = parseTmuxLayout(text);
    assert.deepEqual(windowsToCloseAfterLayout(r), []);
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { activityBarGroupForShortcut, buildActivityBar } from "../src/lib/sessionActivityBar.js";

test("groups tabs, picks the newest as target and flags the active group", () => {
  const bar = buildActivityBar([
    { id: "git", type: "git", openedAt: 1 },
    { id: "b1", type: "browser", openedAt: 2 },
    { id: "b2", type: "browser-use", openedAt: 5 },
  ] as never, "b1");
  const byId = Object.fromEntries(bar.map((i) => [i.id, i]));
  assert.equal(byId.browser!.targetTabId, "b2");
  assert.equal(byId.browser!.count, 2);
  assert.equal(byId.browser!.active, true);
  assert.equal(byId.changes!.active, false);
  assert.equal(byId.files!.disabled, true);
  assert.equal(byId.canvases!.targetTabId, undefined);
});

test("shortcuts map digits per platform", () => {
  assert.equal(activityBarGroupForShortcut({ key: "2", altKey: true, ctrlKey: true, metaKey: false }, false), "files");
  assert.equal(activityBarGroupForShortcut({ key: "4", altKey: true, ctrlKey: false, metaKey: true }, true), "canvases");
  assert.equal(activityBarGroupForShortcut({ key: "4", altKey: true, ctrlKey: true, metaKey: false }, true), undefined);
  assert.equal(activityBarGroupForShortcut({ key: "5", altKey: true, ctrlKey: true, metaKey: false }, false), undefined);
});

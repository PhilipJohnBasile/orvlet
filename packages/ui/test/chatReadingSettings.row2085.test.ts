import assert from "node:assert/strict";
import test from "node:test";
import { breadcrumbLabel, foldTargetForClick, resolveBreadcrumb, type ActivityFold } from "../src/v4/activityBreadcrumb.js";
import {
  DEFAULT_CHAT_READING_SETTINGS, normalizeChatReadingSettings, orderMessages, readingWidthCss,
} from "../src/v4/chatReadingSettings.js";

const folds: ActivityFold[] = [
  { id: "act", label: "Activity", kind: "activity", expanded: true, headerTop: 100, bottom: 900 },
  { id: "think", label: "Thinking", kind: "thinking", expanded: true, headerTop: 200, bottom: 500 },
  { id: "tool", label: "Read file", kind: "tool", expanded: false, headerTop: 520, bottom: 700 },
];
test("breadcrumb names the enclosing path only when the header has scrolled off", () => {
  assert.equal(resolveBreadcrumb(folds, 50), null);
  assert.equal(resolveBreadcrumb(folds, 150)!.path.join(","), "Activity");
  const nested = resolveBreadcrumb(folds, 300)!;
  assert.equal(breadcrumbLabel(nested), "Activity › Thinking");
  assert.equal(foldTargetForClick(nested), "think");
  assert.equal(resolveBreadcrumb(folds, 600)!.path.join(","), "Activity");
  assert.equal(resolveBreadcrumb(folds, 950), null);
});
test("settings normalize without resetting valid fields", () => {
  assert.deepEqual(normalizeChatReadingSettings(undefined), DEFAULT_CHAT_READING_SETTINGS);
  assert.deepEqual(normalizeChatReadingSettings({ messageOrder: "newest-first", composerSize: "bogus", readingWidth: 500 }), {
    messageOrder: "newest-first", composerSize: "comfortable", readingWidth: 140,
  });
  assert.equal(normalizeChatReadingSettings({ readingWidth: "x" }).readingWidth, "default");
  assert.equal(normalizeChatReadingSettings({ readingWidth: "fit" }).readingWidth, "fit");
});
test("order and width", () => {
  assert.deepEqual(orderMessages([1, 2, 3], "newest-first"), [3, 2, 1]);
  assert.deepEqual(orderMessages([1, 2, 3], "oldest-first"), [1, 2, 3]);
  assert.equal(readingWidthCss(DEFAULT_CHAT_READING_SETTINGS), null);
  assert.equal(readingWidthCss({ ...DEFAULT_CHAT_READING_SETTINGS, readingWidth: "fit" }), "none");
  assert.equal(readingWidthCss({ ...DEFAULT_CHAT_READING_SETTINGS, readingWidth: 90 }), "90ch");
});

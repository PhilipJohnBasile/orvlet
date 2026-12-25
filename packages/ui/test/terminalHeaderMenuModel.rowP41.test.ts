import assert from "node:assert/strict";
import test from "node:test";
import {
  keepRunningOffNeedsConfirm,
  normalizeTerminalFontFamily,
  terminalFontFamilyChanged,
} from "../src/terminal/terminalHeaderMenuModel.js";

test("font family is trimmed and change detection ignores whitespace", () => {
  assert.equal(normalizeTerminalFontFamily("  Menlo "), "Menlo");
  assert.equal(terminalFontFamilyChanged("Menlo", " Menlo "), false);
  assert.equal(terminalFontFamilyChanged(undefined, ""), false);
  assert.equal(terminalFontFamilyChanged("Menlo", "Monaco"), true);
});

test("turning keep-running off confirms only with live shells or another version", () => {
  assert.equal(keepRunningOffNeedsConfirm(0, false), false);
  assert.equal(keepRunningOffNeedsConfirm(2, false), true);
  assert.equal(keepRunningOffNeedsConfirm(0, true), true);
});

// Run with: cd packages/ui && pnpm exec tsx --test test/terminalImeChords.row2089.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { imeControlBytes, type ImeKeyEventLike } from "../src/terminal/terminalImeChords.js";

const key = (over: Partial<ImeKeyEventLike>): ImeKeyEventLike => ({
  type: "keydown", code: "", ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, isComposing: true, keyCode: 229, ...over,
});

test("Ctrl+C, Ctrl+D and Escape send their bytes during composition", () => {
  assert.equal(imeControlBytes(key({ code: "KeyC", ctrlKey: true })), "\u0003");
  assert.equal(imeControlBytes(key({ code: "KeyD", ctrlKey: true })), "\u0004");
  assert.equal(imeControlBytes(key({ code: "Escape" })), "\u001b");
});

test("keyCode 229 alone counts as composing", () => {
  assert.equal(imeControlBytes(key({ code: "KeyC", ctrlKey: true, isComposing: false })), "\u0003");
});

test("other keys, modifiers, keyup and non-composing events are left to xterm", () => {
  assert.equal(imeControlBytes(key({ code: "KeyA", ctrlKey: true })), null);
  assert.equal(imeControlBytes(key({ code: "KeyC", ctrlKey: true, metaKey: true })), null);
  assert.equal(imeControlBytes(key({ code: "KeyC", ctrlKey: true, shiftKey: true })), null);
  assert.equal(imeControlBytes(key({ code: "KeyC", ctrlKey: true, type: "keyup" })), null);
  assert.equal(imeControlBytes(key({ code: "KeyC", ctrlKey: true, isComposing: false, keyCode: 67 })), null);
  assert.equal(imeControlBytes(key({ code: "KeyC" })), null);
});

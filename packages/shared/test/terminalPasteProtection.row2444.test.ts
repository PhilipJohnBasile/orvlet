import assert from "node:assert/strict";
import test from "node:test";
import { pasteNeedsConfirmation } from "../src/terminalInsertion.ts";

test("line breaks need confirmation without bracketed paste (CR-only, LF, CRLF)", () => {
  for (const text of ["a\rb", "a\nb", "a\r\nb", "ls\r", "\n"]) assert.equal(pasteNeedsConfirmation(text, false), true, JSON.stringify(text));
});
test("no confirmation with bracketed paste or without a line break", () => {
  assert.equal(pasteNeedsConfirmation("a\nb", true), false);
  assert.equal(pasteNeedsConfirmation("echo hi", false), false);
  assert.equal(pasteNeedsConfirmation("", false), false);
});

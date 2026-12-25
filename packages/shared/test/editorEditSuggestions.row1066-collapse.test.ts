// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 1066 collapse guard (specs/edit-suggestions.md, "Parsing"): an edit-suggestion answer that keeps
// fewer than half the lines of a long region lost the region and is no suggestion, unless the user's
// own recent edits removed lines.
import assert from "node:assert/strict";
import test from "node:test";
import { EDIT_REGION_END, EDIT_REGION_START, parseEditSuggestion } from "../src/editorEditSuggestions.js";

const line = (index: number, name: string) => `    ${name} += order.items[${index}].price * order.items[${index}].quantity`;
const region = `${Array.from({ length: 48 }, (_, index) => line(index % 6, "total")).join("\n")}\n    return total\n`;
const renamed = region.replaceAll("    total +=", "    subtotal +=").replace("return total", "return subtotal");
const answer = (text: string) => `${EDIT_REGION_START}${text}${EDIT_REGION_END}`;
const rename = [{ before: "    total = 0", after: "    subtotal = 0" }];

test("1066 collapse guard: the draft path's 7-line answer for a 49-line region is no suggestion", () => {
  // The answer recorded in the row 1066 receipt: six renamed lines and the return.
  const collapsed = `${Array.from({ length: 6 }, (_, index) => line(index, "subtotal")).join("\n")}\n    return subtotal\n`;
  assert.equal(parseEditSuggestion(answer(collapsed), region, rename), null);
});

test("1066 collapse guard: the full rewrite and a partial rewrite that keeps most lines pass", () => {
  assert.equal(parseEditSuggestion(answer(renamed), region, rename), renamed);
  // The target's own 37-line answer kept more than half of the region.
  const partial = `${renamed.split("\n").slice(0, 36).join("\n")}\n    return subtotal\n`;
  assert.equal(parseEditSuggestion(answer(partial), region, rename), partial);
});

test("1066 collapse guard: a user who is deleting lines may get a shrinking rewrite", () => {
  const shrink = `${line(0, "subtotal")}\n    return subtotal\n`;
  const deleting = [{ before: "    a = 1\n    b = 2\n    c = 3", after: "    a = 1" }];
  assert.equal(parseEditSuggestion(answer(shrink), region, deleting), shrink);
  assert.equal(parseEditSuggestion(answer(shrink), region, rename), null);
});

test("1066 collapse guard: regions under 8 lines keep the existing rules", () => {
  const short = "  let port = 8080;\n  let secure = false;\n  let retries = 3;\n  return { port, secure, retries };\n";
  // Three of four lines kept with changes: allowed before and after this guard.
  const answerText = "  const port = 8080;\n  const secure = false;\n  const retries = 3;\n";
  assert.equal(parseEditSuggestion(answer(answerText), short, []), answerText);
});

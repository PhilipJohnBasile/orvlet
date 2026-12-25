// Run with: pnpm exec tsx --tsconfig packages/shared/tsconfig.json --test packages/shared/test/promptTemplateSlots.row2060.test.ts
// specs/prompt-template-slots.md: placeholder parsing, stepping, mirroring and finalizing.
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyTemplateSlotEdit,
  beginTemplateSlotSession,
  finalizeTemplateSlotSession,
  highlightSegments,
  parseTemplateSlots,
  stepTemplateSlotSession,
  stripUnfilledMarkersByText,
  unfilledSlotMarkers,
} from "../src/prompt-template-slots.js";
import { assembleTemplate, stripFrontmatter } from "../src/prompt-template-text.js";

function typeInto(value: string, selection: { start: number; end: number }, text: string) {
  const next = value.slice(0, selection.start) + text + value.slice(selection.end);
  return { next, caret: selection.start + text.length };
}

test("$1, $ARGUMENTS and ${1:-default} become marked slots; repeated numbers share a group", () => {
  const parsed = parseTemplateSlots("Fix $1 in ${2:-src/} then $1 and $ARGUMENTS", "[file] [dir]");
  assert.equal(parsed.text, "Fix ⟨file⟩ in src/ then ⟨file⟩ and ⟨arguments⟩");
  assert.equal(parsed.slots.length, 4);
  assert.equal(parsed.slots[0]!.group, parsed.slots[2]!.group);
  assert.equal(parsed.slots[1]!.filled, true, "a default counts as filled");
  assert.deepEqual(parsed.slots.map((slot) => parsed.text.slice(slot.start, slot.end)), ["⟨file⟩", "src/", "⟨file⟩", "⟨arguments⟩"]);
});

test("Tab and Shift+Tab step through the slots and wrap", () => {
  const begun = beginTemplateSlotSession(parseTemplateSlots("a $1 b $2", "[x] [y]"));
  assert.ok(begun.session);
  assert.deepEqual(begun.selection, { start: 2, end: 5 });
  const forward = stepTemplateSlotSession(begun.value, begun.session!, 1);
  assert.equal(forward.session!.activeIndex, 1);
  const wrapped = stepTemplateSlotSession(forward.value, forward.session!, 1);
  assert.equal(wrapped.session!.activeIndex, 0);
  const back = stepTemplateSlotSession(begun.value, begun.session!, -1);
  assert.equal(back.session!.activeIndex, 1);
});

test("typing in a slot mirrors into its repeats when leaving it, and untouched markers are removed on send", () => {
  const begun = beginTemplateSlotSession(parseTemplateSlots("Review $1, compare $1, then $2", "[file] [note]"));
  let value = begun.value;
  const typed = typeInto(value, begun.selection, "a.ts");
  const edited = applyTemplateSlotEdit(value, typed.next, typed.caret, begun.session!);
  assert.ok(edited);
  value = typed.next;
  const stepped = stepTemplateSlotSession(value, edited!, 1);
  assert.equal(stepped.value, "Review a.ts, compare a.ts, then ⟨note⟩", "the repeat mirrors");
  assert.equal(finalizeTemplateSlotSession(stepped.value, stepped.session), "Review a.ts, compare a.ts, then ");
});

test("Escape keeps the text; a session whose text was replaced entirely ends", () => {
  const begun = beginTemplateSlotSession(parseTemplateSlots("x $1", "[a]"));
  assert.equal(applyTemplateSlotEdit(begun.value, "something else", 14, begun.session!), null);
  assert.equal(finalizeTemplateSlotSession("x ⟨a⟩", null), "x ⟨a⟩", "no session leaves the text alone");
});

test("a template without placeholders has no session", () => {
  const begun = beginTemplateSlotSession(parseTemplateSlots("Just text"));
  assert.equal(begun.session, null);
  assert.deepEqual(begun.selection, { start: 9, end: 9 });
});

test("markers are removed by text when the string differs from the editor text", () => {
  const parsed = parseTemplateSlots("Open $1 and $2 now", "[a] [b]");
  const markers = unfilledSlotMarkers(parsed.text, parsed.slots);
  assert.deepEqual(markers, ["⟨a⟩", "⟨b⟩"]);
  assert.equal(stripUnfilledMarkersByText("[@file](x) Open ⟨a⟩ and ⟨b⟩ now", markers), "[@file](x) Open and now");
});

test("highlight segments mark unfilled, filled and active slots", () => {
  const parsed = parseTemplateSlots("a $1 ${2:-b}");
  const states = highlightSegments(parsed.text, parsed.slots, 0).map((segment) => segment.state);
  assert.deepEqual(states, ["plain", "active", "plain", "filled"]);
});

test("frontmatter is stripped from a saved template and assembled again", () => {
  const file = assembleTemplate("Review a file", "[file]", "Review $1");
  assert.equal(file, '---\ndescription: "Review a file"\nargument-hint: "[file]"\n---\n\nReview $1');
  assert.equal(stripFrontmatter(file), "Review $1");
  assert.equal(stripFrontmatter("﻿no frontmatter\r\nline"), "no frontmatter\nline");
});

test("quotes around a stored argument hint never reach the markers", () => {
  const parsed = parseTemplateSlots("Review $1 on $2", '"[file] [focus]"');
  assert.equal(parsed.text, "Review ⟨file⟩ on ⟨focus⟩");
});

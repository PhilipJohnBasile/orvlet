import assert from "node:assert/strict";
import test from "node:test";
import { resolveReasoningBoldLead } from "../src/components/ai-elements/reasoning.js";

test("bold first line becomes the teaser", () => {
  assert.equal(resolveReasoningBoldLead("**Planning the change**\nMore text"), "Planning the change");
  assert.equal(resolveReasoningBoldLead("\n\n  __Checking tests__ now"), "Checking tests");
});
test("no teaser when the first line is not bold-led", () => {
  assert.equal(resolveReasoningBoldLead("Plain start **bold later**"), null);
  assert.equal(resolveReasoningBoldLead("**"), null);
  assert.equal(resolveReasoningBoldLead(""), null);
});

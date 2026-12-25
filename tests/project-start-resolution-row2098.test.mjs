import assert from "node:assert/strict";
import test from "node:test";
import { assessPlantCorrection, assessResolutionEvidence } from "./fixtures/project-start-resolution.row2098.mjs";
const corrected = "---\nstatus: draft\n---\n## Users\nBoth roommates share plant care.\n## Capabilities\nShared care records who last watered each plant.\n## Non-Goals\nNo weather integration.\n";
test("appendix presence cannot pass the affected-section acceptance check", () => {
  const appendixOnly = "## Users\nPlant owner.\n## Capabilities\nWater reminders.\n## Non-Goals\nNo multi-user collaboration.\n## User Corrections\nBoth roommates share plant care and record who last watered each plant.\n";
  assert.ok(Object.values(assessPlantCorrection(appendixOnly)).every(value => !value));
  assert.ok(Object.values(assessPlantCorrection(corrected)).every(Boolean));
  assert.equal(assessPlantCorrection(corrected.replace("No weather integration.", "No multi-user collaboration.")).noUnresolvedExclusion, false);
  assert.equal(assessPlantCorrection(corrected.replace("Shared care records", "Shared care does not record")).noUnresolvedExclusion, false);
});
test("source-app evidence requires successful writing skill in order and returned byte-bound resolution", () => {
  const messages = [], report = { correctionResolution: { draft: corrected } };
  function tool(id, name, input, text) {
    messages.push({ role: "assistant", tool_calls: [{ id, function: { name, arguments: JSON.stringify(input) } }] }, { role: "tool", tool_call_id: id, content: text });
  }
  tool("overview", "AskUserQuestion", { questions: [{ header: "Overview" }] }, 'Overview="Confirm"');
  tool("writing", "Skill", { skill: "orvlet-guide:writing-specs" }, '<skill_content name="writing-specs">Quality bar</skill_content>');
  tool("save", "SpecCreate", {}, "created");
  tool("resolution", "AskUserQuestion", { questions: [{ header: "Corrections", question: corrected }] }, 'Corrections="Accept correction resolution"');
  const goal = corrected.replace("status: draft", "status: active");
  assert.ok(assessResolutionEvidence([{ messages }], goal, report).every(c => c.ok));
  for (const id of ["writing", "resolution"]) assert.ok(assessResolutionEvidence([{ messages: messages.filter(m => m.tool_call_id !== id) }], goal, report).some(c => !c.ok));
  assert.equal(assessResolutionEvidence([{ messages }], goal + "Changed", report)[2].ok, false);
  assert.equal(assessResolutionEvidence([{ messages: [...messages.slice(4,6), ...messages.slice(0,4), ...messages.slice(6)] }], goal, report)[0].ok, false);
});

test("shared responsibility by multiple caretakers is valid core wording", () => {
  const wording = corrected.replace("Shared care records who last watered each plant.", "Record who last watered each plant and support multiple caretakers sharing responsibility.");
  assert.ok(Object.values(assessPlantCorrection(wording)).every(Boolean));
});

test("multiple-users exclusion contradicts shared care", () => {
  assert.equal(assessPlantCorrection(corrected.replace("No weather integration.", "No support for multiple users or syncing across devices.")).noUnresolvedExclusion, false);
});

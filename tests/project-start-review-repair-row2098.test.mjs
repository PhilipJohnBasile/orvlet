import assert from "node:assert/strict";
import test from "node:test";
import { assessReviewRepair } from "./fixtures/project-start-review-repair.row2098.mjs";

test("review-repair evidence requires returned Resume sequence and exact saved late correction", () => {
  const correction = "Both households.";
  const report = { restart: { selectedOriginalTask: true }, repeatedResumeStop: { continuationSent: true }, lateCorrection: { text: correction } };
  const messages = [];
  for (const [id, header, answer] of [["1", "Resume", "Stop interview"], ["2", "Resume", "Resume interview"], ["3", "Problem", "Confirm"], ["4", "Alternatives", correction]]) {
    messages.push({ role: "assistant", tool_calls: [{ id, function: { name: "AskUserQuestion", arguments: JSON.stringify({ questions: [{ header }] }) } }] });
    messages.push({ role: "tool", tool_call_id: id, content: `Question="${answer}"` });
  }
  const requests = [{ tool_choice: "required", tools: [{ function: { name: "Skill" } }], messages }];
  const goal = `## User Corrections\n- ${JSON.stringify(correction)}`;
  assert.ok(assessReviewRepair(requests, goal, report).every(check => check.ok));
  assert.equal(assessReviewRepair(requests, "", report)[1].ok, false);
  for (const id of ["1", "2", "3", "4"]) {
    const altered = [{ ...requests[0], messages: messages.filter(message => message.tool_call_id !== id) }];
    assert.ok(assessReviewRepair(altered, goal, report).some(check => !check.ok), `missing returned answer ${id}`);
  }
  assert.ok(assessReviewRepair([], goal, report).every(check => !check.ok));
});

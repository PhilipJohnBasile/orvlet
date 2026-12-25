import assert from "node:assert/strict";
import test from "node:test";
import { assessResearchCompletion } from "./fixtures/project-start-research-evidence.row2098.mjs";
const source = "Example supports English and Polish.";
const call = (id, name, input) => ({ role: "assistant", tool_calls: [{ id, function: { name, arguments: JSON.stringify(input) } }] });
const result = (id, content) => ({ role: "tool", tool_call_id: id, content });
function data() {
  return [{ tool_choice: "required", messages: [
    call("consent", "AskUserQuestion", { questions: [{ header: "Alternatives" }] }), result("consent", '"Research?"="Research alternatives"'),
    call("fetch1", "WebFetch", { url: "https://one.example/" }), result("fetch1", source),
    call("fetch2", "WebFetch", { url: "https://two.example/" }), result("fetch2", source),
    { role: "user", content: `Available evidence: ${JSON.stringify(["https://one.example/", "https://two.example/"].map(url => ({ url, text: source })))}\n</system-reminder>` },
  ] }];
}
const goal = ["https://one.example/", "https://two.example/"].map(url => `- Name: Example\n  Source: ${url}\n  Evidence: ${source}`).join("\n\n") + "\nFeature gaps: Not assessed.";
test("research evidence requires consent, request policy and two saved source-matching entries", () => {
  assert.ok(assessResearchCompletion(data(), goal, {}, false).every(c => c.ok));
  for (const bad of [goal.replaceAll(source, "An invented quote with no source support."), goal.replace("https://one.example/", "https://unfetched.example/"), "A prose shortlist"])
    assert.equal(assessResearchCompletion(data(), bad, {}, false).at(-1).ok, false);
  const unapproved = data(); unapproved[0].messages.splice(0, 2);
  assert.equal(assessResearchCompletion(unapproved, goal, {}, false)[0].ok, false);
});
test("failed fetch cannot pass skip evidence without explicit returned skip choice", () => {
  const requests = data(); requests[0].messages = requests[0].messages.slice(0, 4);
  requests[0].messages[3] = result("fetch1", "Permission denied");
  const report = { permissions: [{ choice: "rejectOnce" }] };
  const skipped = "Research status: Skipped by user.\nNo verified shortlist was produced.";
  assert.equal(assessResearchCompletion(requests, skipped, report, true).at(-1).ok, false);
  requests[0].messages.push(call("skip", "AskUserQuestion", { questions: [{ header: "Research" }] }), result("skip", '"Continue?"="Continue without research"'));
  assert.ok(assessResearchCompletion(requests, skipped, report, true).every(c => c.ok));
});

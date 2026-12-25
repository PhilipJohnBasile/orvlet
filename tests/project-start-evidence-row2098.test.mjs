import assert from "node:assert/strict";
import test from "node:test";
import { assessProjectInterview, assessCorrectionDelivery, assessFinalReview } from "./fixtures/project-start-evidence.row2098.mjs";
const doc = (status, headings) =>
  `---\nid: plants\ntype: goal-and-requirements\nstatus: ${status}\n---\n# Plants\n${headings.map((h) => `## ${h}\nConfirmed ${h}.\n`).join("")}`;
const headings = ["Overview", "Problem", "Users", "Capabilities", "Non-Goals"];
const call = (name, args) => ({
  id: name + JSON.stringify(args),
  function: { name, arguments: JSON.stringify(args) },
});
const calls = [
  call("Skill", { skill: "orvlet-guide:choosing-a-workflow" }),
  call("Skill", { skill: "orvlet-guide:starting-a-new-project" }),
  call("AskUserQuestion", { questions: [] }),
  call("SpecEditFrontmatter", { file_path: "goal-and-requirements.md", set: { status: "active" } }),
];
const evidence = () => ({
  requests: [{ messages: [
    { role: "assistant", tool_calls: calls.slice(0, -1) },
    { role: "assistant", tool_calls: [{ id: "review", function: { name: "AskUserQuestion", arguments: JSON.stringify({ questions: [{ header: "Review", question: doc("draft", headings) }] }) } }] },
    { role: "tool", tool_call_id: "review", content: 'User answered: "Review"="Approve and activate"' },
    { role: "assistant", tool_calls: calls.slice(-1) },
  ] }],
  answeredRounds: 3,
  snapshots: [
    { text: doc("draft", ["Overview"]), answeredRounds: 1 },
    { text: doc("draft", headings), answeredRounds: 2 },
    { text: doc("active", headings), answeredRounds: 3 },
  ],
});
test("a routed, answered interview with incremental draft evidence passes the bounded checks", () => {
  assert.ok(assessProjectInterview(evidence()).every((c) => c.ok));
});
test("catalog mentions and a final file cannot qualify an interview", () => {
  const e = evidence();
  e.requests = [
    {
      messages: [
        {
          role: "system",
          content: "choosing-a-workflow starting-a-new-project",
          tool_calls: calls,
        },
      ],
    },
  ];
  e.snapshots = e.snapshots.slice(-1);
  e.answeredRounds = 0;
  const checks = assessProjectInterview(e);
  assert.equal(checks[0].ok, false);
  assert.equal(checks[1].ok, false);
  assert.equal(checks[2].ok, false);
});
test("a scaffold, missing personal sections, or a one-shot draft fails", () => {
  const e = evidence();
  e.snapshots = [{ text: doc("draft", ["Overview", "Capabilities"]), answeredRounds: 2 }];
  const checks = assessProjectInterview(e);
  assert.equal(checks[2].ok, false);
  assert.equal(checks[3].ok, false);
  assert.equal(checks[4].ok, false);
});
test("repeated snapshots without an intervening answer do not prove incremental confirmation", () => {
  const e = evidence();
  e.snapshots[1].answeredRounds = 1;
  assert.equal(assessProjectInterview(e)[2].ok, false);
});

test("the setup dispatcher is accepted only when it loads the actual interview", () => {
  const e = evidence();
  e.requests[0].messages[0].tool_calls = [call("Skill", {skill: "orvlet-guide:setting-up-a-project"}), ...calls.slice(1)];
  assert.equal(assessProjectInterview(e)[0].ok, true);
  e.requests[0].messages[0].tool_calls = [call("Skill", {skill: "orvlet-guide:setting-up-a-project"})];
  assert.equal(assessProjectInterview(e)[0].ok, false);
});

test("status text in a document body cannot stand in for frontmatter", () => {
  const e = evidence();
  e.snapshots = e.snapshots.map(s => ({...s, text:s.text.replace(/^---\n/, "# Not frontmatter\n")}));
  assert.equal(assessProjectInterview(e)[2].ok, false);
  assert.equal(assessProjectInterview(e)[4].ok, false);
});

test("a typographic hyphen in Non-Goals is the same core subject", () => {
  const e = evidence();
  e.snapshots = e.snapshots.map(s => ({ ...s, text: s.text.replace("Non-Goals", "Non‑Goals") }));
  assert.equal(assessProjectInterview(e)[3].ok, true);
});

test("correction delivery requires the exact text in a tool result sent to the model", () => {
  const text = "My roommate shares plant care.";
  const request = role => [{ messages: [
    { role: "assistant", tool_calls: [{ id: "q", function: { name: "AskUserQuestion" } }] },
    { role, content: text, tool_call_id: "q" },
  ] }];
  assert.equal(assessCorrectionDelivery(request("tool"), text).ok, true);
  assert.equal(assessCorrectionDelivery(request("assistant"), text).ok, false);
  assert.equal(assessCorrectionDelivery(request("user"), text).ok, false);
  assert.equal(assessCorrectionDelivery([{ messages: [{ role: "tool", content: "No answers supplied" }] }], text).ok, false);
  assert.equal(assessCorrectionDelivery(request("tool"), undefined).ok, false);
  const unrelated = request("tool");
  unrelated[0].messages[0].tool_calls[0].function.name = "Write";
  assert.equal(assessCorrectionDelivery(unrelated, text).ok, false);
});

test("activation without correlated affirmative final review fails", () => {
  const e = evidence();
  e.requests[0].messages[2].content = "No answers supplied";
  assert.equal(assessFinalReview(e.requests).ok, false);
  e.requests[0].messages[2].content = 'User answered: "Review"="Approve and activate"';
  e.requests[0].messages[2].tool_call_id = "another-question";
  assert.equal(assessFinalReview(e.requests).ok, false);
});

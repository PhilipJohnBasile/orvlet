// The local larger-task classifier and verifier (rows 2770, 2777). Pure and network-free.
import assert from "node:assert/strict";
import test from "node:test";
import { classifyLargeTask, verifyPlannedTask } from "../src/large-task.ts";

test("a report request in an ordinary chat is a larger task", () => {
  const result = classifyLargeTask("Write a report on the launch, include the numbers, and save it as launch.md");
  assert.equal(result.kind, "task");
  assert.ok(result.deliverables.includes("report"));
  assert.match(result.reasons.join(", "), /report/u);
});

test("a spreadsheet or presentation request is a larger task with its deliverable", () => {
  const sheet = classifyLargeTask("Create a spreadsheet that tracks the monthly budget");
  assert.equal(sheet.kind, "task");
  assert.ok(sheet.deliverables.includes("spreadsheet"));
  const deck = classifyLargeTask("Build a 10-slide presentation from the research memo");
  assert.equal(deck.kind, "task");
  assert.ok(deck.deliverables.includes("presentation"));
});

test("a short question stays a chat and can be answered directly", () => {
  const result = classifyLargeTask("What time is it in Berlin?");
  assert.equal(result.kind, "chat");
  assert.equal(result.score < 0.5, true);
});

test("a long multi-step brief scores higher than a short one", () => {
  const short = classifyLargeTask("Write a report");
  const long = classifyLargeTask(
    "First research the market. Then compare the three vendors. Then write a report with a budget spreadsheet and a slide deck. Save each file in the project.",
  );
  assert.ok(long.score > short.score);
  assert.equal(long.kind, "task");
  assert.ok(long.deliverables.length >= 3);
});

test("the verifier requires a complete plan, a deliverable and no failed tool", () => {
  const ok = verifyPlannedTask({
    steps: [
      { content: "Research", status: "completed" },
      { content: "Write", status: "completed" },
    ],
    toolCalls: [
      { name: "Write", status: "completed" },
      { name: "present", status: "completed" },
    ],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.completedSteps, 2);
  assert.equal(ok.deliverables, 2);
});

test("the verifier reports a finished plan whose result is not done", () => {
  const review = verifyPlannedTask({
    steps: [{ content: "Research", status: "completed" }, { content: "Write", status: "pending" }],
    toolCalls: [{ name: "Bash", status: "error" }],
  });
  assert.equal(review.ok, false);
  assert.equal(review.checks.find((check) => check.id === "progress")?.ok, false);
  assert.equal(review.checks.find((check) => check.id === "deliverable")?.ok, false);
  assert.equal(review.checks.find((check) => check.id === "tools")?.ok, false);
});

test("a chat with no plan is not reported as verified", () => {
  const result = verifyPlannedTask({ steps: [], toolCalls: [] });
  assert.equal(result.planned, false);
  assert.equal(result.ok, false);
});

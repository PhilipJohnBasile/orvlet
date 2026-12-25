// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/plan-steps.test.ts
// Structured, editable plans (specs/plan-approval.md): step extraction and rewriting, the approved
// plan seeding the todo list, the model text, and the projection reading the seeded steps back.
import assert from "node:assert/strict";
import test from "node:test";
import type { TodoItem } from "@orvlet/contracts";
import {
  approvedPlanFromExitPlanResult,
  extractPlanStepLines,
  extractPlanSteps,
  readEditedPlan,
  replacePlanSteps,
  seededPlanStepsFromExitPlanResult,
} from "@orvlet/shared";
import { exitPlanModeToolEntry } from "../src/tool/handlers/plan-mode.ts";

test("checklist items are the steps; nested items and fenced code are not", () => {
  const plan = [
    "# Plan",
    "",
    "- [ ] Parse the input",
    "  - detail that belongs to the step",
    "- [x] Write tests",
    "   * [ ] Update docs",
    "",
    "```md",
    "- [ ] not a step inside a fence",
    "```",
  ].join("\n");
  assert.deepEqual(extractPlanSteps(plan), ["Parse the input", "Write tests", "Update docs"]);
  assert.deepEqual(extractPlanStepLines(plan).map((step) => step.checked), [false, true, false]);
});

test("without a checklist, top-level ordered items are the steps", () => {
  assert.deepEqual(extractPlanSteps("Intro\n\n1. First\n2) Second\n   3. nested? no, 3 spaces is top-level\n"), [
    "First",
    "Second",
    "nested? no, 3 spaces is top-level",
  ]);
  assert.deepEqual(extractPlanSteps("Just prose.\n- a bullet"), []);
});

test("limits: 50 steps, 500 characters each", () => {
  const many = Array.from({ length: 60 }, (_, index) => `- [ ] step ${index}`).join("\n");
  assert.equal(extractPlanSteps(many).length, 50);
  const long = extractPlanSteps(`- [ ] ${"x".repeat(600)}`)[0]!;
  assert.equal(long.length, 500);
  assert.ok(long.endsWith("…"));
});

test("replacePlanSteps rewrites the step list in place", () => {
  const plan = "# Plan\n\nContext.\n\n- [ ] A\n  - A detail\n- [ ] B\n\n## Risks\n\nNone.";
  const next = replacePlanSteps(plan, ["A", "New step", "", "B\nwith newline"]);
  assert.equal(next, "# Plan\n\nContext.\n\n- [ ] A\n- [ ] New step\n- [ ] B with newline\n\n## Risks\n\nNone.");
  assert.deepEqual(extractPlanSteps(next), ["A", "New step", "B with newline"]);
  const noSteps = replacePlanSteps("Do the thing.", ["One", "Two"]);
  assert.equal(noSteps, "Do the thing.\n\n## Steps\n\n- [ ] One\n- [ ] Two\n");
  assert.equal(replacePlanSteps("Only prose.", []), "Only prose.");
});

test("readEditedPlan accepts 1–20,000 characters of text only", () => {
  assert.equal(readEditedPlan("- [ ] A"), "- [ ] A");
  assert.equal(readEditedPlan("   "), undefined);
  assert.equal(readEditedPlan(42), undefined);
  assert.equal(readEditedPlan("x".repeat(20_001)), undefined);
});

function exitContext(store: { todos: TodoItem[] | null; fail?: boolean }) {
  return {
    toolCallId: "call_1",
    sessionId: "session",
    abortSignal: new AbortController().signal,
    sessionModePort: {
      getMode: () => "plan",
      isPlanEnabled: () => true,
      getPrePlanMode: () => "build",
      enterPlanMode: async () => ({ mode: "plan", previousMode: "build" }),
      exitPlanMode: async () => ({ mode: "build", previousMode: "plan" }),
    },
    sessionStore: {
      updateTodos: async ({ todos }: { todos: TodoItem[] }) => {
        if (store.fail) throw new Error("disk full");
        store.todos = todos;
      },
    },
  } as never;
}

test("approval seeds the todo list from the plan's steps and tells the model to tick them", async () => {
  const store: { todos: TodoItem[] | null } = { todos: null };
  const output = (await exitPlanModeToolEntry.handler(
    { plan: "# Plan\n\n- [ ] Parse\n- [ ] Test", planEditedByUser: true },
    exitContext(store),
  )) as Record<string, unknown>;
  const expected: TodoItem[] = [
    { content: "Parse", status: "pending", priority: "medium" },
    { content: "Test", status: "pending", priority: "medium" },
  ];
  assert.deepEqual(store.todos, expected);
  assert.deepEqual(output.todos, expected);
  assert.equal(output.planEditedByUser, true);
  const text = String(exitPlanModeToolEntry.formatModelContent?.(output));
  assert.match(text, /The approved plan's 2 steps are now your todo list\. Work through them in order/);
  assert.match(text, /The user edited the plan before approving it\. Follow this version\./);
  // The conversation projection reads the same steps back from this text, and the plan pane reads
  // the approved (edited) plan from it.
  assert.deepEqual(seededPlanStepsFromExitPlanResult(text), ["Parse", "Test"]);
  assert.equal(approvedPlanFromExitPlanResult(text), "# Plan\n\n- [ ] Parse\n- [ ] Test");
  assert.equal(approvedPlanFromExitPlanResult("no heading"), null);
});

test("a plan without steps, or a failing store, leaves the todo list alone", async () => {
  const store: { todos: TodoItem[] | null; fail?: boolean } = { todos: null };
  const output = (await exitPlanModeToolEntry.handler({ plan: "Just do it carefully." }, exitContext(store))) as Record<string, unknown>;
  assert.equal(store.todos, null);
  assert.equal(output.todos, undefined);
  const text = String(exitPlanModeToolEntry.formatModelContent?.(output));
  assert.match(text, /Start with updating your todo list if applicable/);
  assert.equal(seededPlanStepsFromExitPlanResult(text), null);
  const failing = { todos: null, fail: true };
  const failed = (await exitPlanModeToolEntry.handler({ plan: "- [ ] A" }, exitContext(failing))) as Record<string, unknown>;
  assert.equal(failed.todos, undefined, "the plan is approved either way");
});

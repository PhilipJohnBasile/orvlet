// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskOrganization.test.ts
// Organize tasks with a model (specs/project-classification.md): the request, answer validation and
// the apply plan.
import assert from "node:assert/strict";
import test from "node:test";
import {
  ORGANIZATION_MAX_NEW_COLLECTIONS,
  ORGANIZATION_MAX_TASKS,
  applyOrganizationPlan,
  buildOrganizationRequest,
  parseOrganizationAnswer,
} from "../src/sidebar-tasks/taskOrganization.js";

const tasks = [
  { taskId: "t1", title: "Fix the tokenizer crash", workspacePath: "/Users/me/code/parser" },
  { taskId: "t2", title: "Add parser benchmarks", workspacePath: "/Users/me/code/parser" },
  { taskId: "t3", title: "Plan the Q4 launch email", workspacePath: "/Users/me/notes", workspaceIdentity: "/Users/me/notes" },
];
const collections = [
  { id: "g-parser", title: "Parser", description: "Parser work" },
  { id: "orvlet-default-group-cron", title: "Scheduled" },
];

test("the request carries titles and folder names only, and the user's collections", () => {
  const request = buildOrganizationRequest(tasks, collections);
  const payload = JSON.parse(request.messages[1]!.content) as { tasks: Array<Record<string, string>>; collections: Array<Record<string, string>> };
  assert.deepEqual(payload.tasks[0], { taskId: "t1", title: "Fix the tokenizer crash", folder: "parser" });
  assert.doesNotMatch(request.messages[1]!.content, /\/Users\/me/, "no paths");
  assert.deepEqual(payload.collections, [{ name: "Parser", description: "Parser work" }], "Scheduled is not offered");
  assert.match(request.messages[0]!.content, /exactly one JSON object/);
  const many = buildOrganizationRequest(
    Array.from({ length: ORGANIZATION_MAX_TASKS + 5 }, (_, index) => ({ taskId: `t${index}`, title: `Task ${index}`, workspacePath: "/p" })),
    [],
  );
  assert.equal(many.tasks.length, ORGANIZATION_MAX_TASKS);
});

test("answers are validated: unknown ids, duplicates, name matching, new-collection limit, descriptions", () => {
  const request = buildOrganizationRequest(tasks, collections);
  const answer = {
    assignments: [
      { taskId: "t1", collection: "parser" },
      { taskId: "t1", collection: "Other" },
      { taskId: "nope", collection: "Parser" },
      { taskId: "t2", collection: "Parser" },
      { taskId: "t3", collection: "Planning" },
    ],
    collections: [
      { name: "Parser", description: "Everything about the parser." },
      { name: "planning", description: `Launch plans ${"and more ".repeat(40)}` },
      { name: "Unused", description: "Not assigned" },
    ],
  };
  const parsed = parseOrganizationAnswer(`Here you go:\n${JSON.stringify(answer)}`, request);
  assert.equal(parsed.ok, true);
  const plan = (parsed as { plan: import("../src/sidebar-tasks/taskOrganization.js").OrganizationPlan }).plan;
  assert.deepEqual(plan.assignments.map((entry) => [entry.taskId, entry.collection, entry.groupId]), [
    ["t1", "Parser", "g-parser"],
    ["t2", "Parser", "g-parser"],
    ["t3", "Planning", null],
  ]);
  assert.deepEqual(plan.newCollections, ["Planning"]);
  assert.deepEqual(plan.descriptions.map((entry) => [entry.collection, entry.groupId]), [
    ["Parser", "g-parser"],
    ["Planning", null],
  ]);
  assert.equal(plan.descriptions[1]!.description.length, 200);
  assert.equal(parseOrganizationAnswer("I would group them by topic.", request).ok, false);

  const flood = parseOrganizationAnswer(
    JSON.stringify({ assignments: Array.from({ length: 12 }, (_, index) => ({ taskId: index < 3 ? `t${index + 1}` : `x${index}`, collection: `New ${index}` })) }),
    buildOrganizationRequest(
      Array.from({ length: 12 }, (_, index) => ({ taskId: index < 3 ? `t${index + 1}` : `x${index}`, title: `T${index}`, workspacePath: "/p" })),
      [],
    ),
  );
  assert.equal((flood as { plan: { newCollections: string[] } }).plan.newCollections.length, ORGANIZATION_MAX_NEW_COLLECTIONS);
});

test("apply creates only needed new collections, files the checked tasks and saves checked descriptions", async () => {
  const request = buildOrganizationRequest(tasks, collections);
  const parsed = parseOrganizationAnswer(
    JSON.stringify({
      assignments: [
        { taskId: "t1", collection: "Parser" },
        { taskId: "t2", collection: "Benchmarks" },
        { taskId: "t3", collection: "Planning" },
      ],
      collections: [
        { name: "Parser", description: "Parser work, updated." },
        { name: "Planning", description: "Plans." },
      ],
    }),
    request,
  ) as { plan: import("../src/sidebar-tasks/taskOrganization.js").OrganizationPlan };
  const calls: string[] = [];
  const outcome = await applyOrganizationPlan(
    parsed.plan,
    { assignments: new Set(["t1", "t3"]), descriptions: new Set(["Parser", "Planning"]) },
    new Map([["Planning", "Launch plans and emails."]]),
    {
      createTaskGroup: async ({ title }) => {
        calls.push(`create ${title}`);
        return { id: `new-${title}` };
      },
      setTaskCollection: async ({ taskId, groupId }) => void calls.push(`file ${taskId} ${groupId}`),
      setTaskGroupDescription: async ({ groupId, description }) => void calls.push(`describe ${groupId} ${description}`),
    },
  );
  assert.deepEqual(calls, [
    "create Planning",
    "file t1 g-parser",
    "file t3 new-Planning",
    "describe g-parser Parser work, updated.",
    "describe new-Planning Launch plans and emails.",
  ]);
  assert.deepEqual(outcome, { created: 1, moved: 2, described: 2 });
});

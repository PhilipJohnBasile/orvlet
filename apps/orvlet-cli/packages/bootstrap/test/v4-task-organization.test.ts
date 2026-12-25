// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-task-organization.test.ts
// Organize tasks with a model (specs/project-classification.md): the desktop's request goes
// through workspace/generateText of the real protocol agent to a scripted OpenAI-compatible model
// on 127.0.0.1, and its answer validates into the plan the dialog shows.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import {
  ORGANIZATION_MAX_OUTPUT_TOKENS,
  ORGANIZATION_QUERY_SOURCE,
  buildOrganizationRequest,
  parseOrganizationAnswer,
} from "../../../../../packages/ui/src/sidebar-tasks/taskOrganization.ts";
import { startProtocolAgent, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
const seen: string[] = [];

before(async () => {
  harness = await startProtocolAgent(() => ({ text: "Done." }), {
    sideText: (body) => {
      const text = JSON.stringify(body.messages);
      if (!text.includes("organize a developer's tasks")) return "Fixture title";
      seen.push(text);
      return JSON.stringify({
        assignments: [
          { taskId: "t-parser", collection: "Parser" },
          { taskId: "t-bench", collection: "Parser" },
          { taskId: "t-email", collection: "Launch" },
        ],
        collections: [
          { name: "Parser", description: "Parsing and tokenizer work." },
          { name: "Launch", description: "Launch planning." },
        ],
      });
    },
  });
});

after(async () => {
  await harness.close();
});

test("the organization request round-trips through the agent into a validated plan", { timeout: 60_000 }, async () => {
  const request = buildOrganizationRequest(
    [
      { taskId: "t-parser", title: "Fix the tokenizer crash", workspacePath: "/Users/me/code/parser" },
      { taskId: "t-bench", title: "Add parser benchmarks", workspacePath: "/Users/me/code/parser" },
      { taskId: "t-email", title: "Draft the launch email", workspacePath: "/Users/me/notes" },
    ],
    [{ id: "g-parser", title: "Parser" }],
  );
  const response = await harness.host.call("workspace/generateText", {
    workspace: { workspacePath: harness.home.workspace, workspaceKey: harness.home.workspace },
    selection: { providerId: "fixture", modelId: "fixture-model", options: { reasoningLevel: "default" } },
    messages: request.messages,
    querySource: ORGANIZATION_QUERY_SOURCE,
    maxOutputTokens: ORGANIZATION_MAX_OUTPUT_TOKENS,
  });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  const parsed = parseOrganizationAnswer((response.result as { text: string }).text, request);
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  const plan = (parsed as { plan: { assignments: Array<{ taskId: string; groupId: string | null }>; newCollections: string[] } }).plan;
  assert.deepEqual(plan.assignments.map((entry) => [entry.taskId, entry.groupId]), [
    ["t-parser", "g-parser"],
    ["t-bench", "g-parser"],
    ["t-email", null],
  ]);
  assert.deepEqual(plan.newCollections, ["Launch"]);
  assert.equal(seen.length, 1);
  assert.match(seen[0]!, /Fix the tokenizer crash/);
  assert.doesNotMatch(seen[0]!, /\/Users\/me/, "folder names only, no paths");
});

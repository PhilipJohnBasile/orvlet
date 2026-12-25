// The parent session's tool lists are a ceiling for every child runtime (specs/agent-profiles.md).

import assert from "node:assert/strict";
import test from "node:test";
import { constrainChildToolListsToParent } from "../src/agent-profile/main-agent-profile.ts";
import { resolveSubagentToolAllowlist } from "../src/runtime/methods/subagent.ts";

function resolveFor(
  config: { toolAllowlist?: readonly string[]; toolDisallowlist?: readonly string[] },
  allowedTools: readonly string[],
): readonly string[] {
  const runtime = {
    config,
    getTools: () => ["Read", "Grep", "Edit", "Write", "Bash"].map((name) => ({ name })),
  } as never;
  const request = { allowedTools, disallowedTools: [] } as never;
  return resolveSubagentToolAllowlist.call(runtime, request, []);
}

test("an explicit subagent tool list cannot widen the parent's profile allowlist", () => {
  const tools = resolveFor({ toolAllowlist: ["Read", "Grep"] }, ["Read", "Edit", "Bash"]);
  assert.ok(tools.includes("Read"));
  assert.ok(!tools.includes("Edit"));
  assert.ok(!tools.includes("Bash"));
});

test("an explicit subagent tool list keeps the parent's hidden tools hidden", () => {
  const tools = resolveFor({ toolDisallowlist: ["Edit", "Write"] }, ["Read", "Edit", "Write"]);
  assert.deepEqual(
    tools.filter((tool) => tool !== "RespondToCoordinator"),
    ["Read"],
  );
});

test("without a parent allowlist the explicit list applies, minus any tool the parent does not have (row 3230)", () => {
  const tools = resolveFor({}, ["Read", "Edit", "TeamBoard", "TeamDispatch"]);
  assert.ok(tools.includes("Edit"));
  assert.ok(!tools.includes("TeamBoard"));
  assert.ok(!tools.includes("TeamDispatch"));
  // Rule patterns keep their meaning.
  assert.ok(resolveFor({}, ["Bash(git:*)"]).includes("Bash(git:*)"));
});

test("workflow actors inherit the parent allowlist and hidden tools as a ceiling", () => {
  assert.deepEqual(
    constrainChildToolListsToParent(
      { toolAllowlist: ["Read", "Grep"], toolDisallowlist: ["Write"] },
      { toolAllowlist: ["Read", "Edit"], toolDisallowlist: ["CreateWorkflow"] },
    ),
    {
      toolAllowlist: ["Read", "RespondToCoordinator", "submit_result", "escalate"],
      toolDisallowlist: ["Write", "CreateWorkflow"],
    },
  );
  const inherited = constrainChildToolListsToParent({ toolAllowlist: ["Read"] }, {});
  assert.deepEqual(inherited.toolAllowlist, [
    "Read",
    "RespondToCoordinator",
    "submit_result",
    "escalate",
  ]);
  assert.deepEqual(constrainChildToolListsToParent({ toolAllowlist: ["*"] }, {}), {});
});

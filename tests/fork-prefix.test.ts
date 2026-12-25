// Run with: pnpm exec tsx --test tests/fork-prefix.test.ts
// specs/forked-subagents.md: the pure request rewrite of a fork child.
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelInputMessage, ModelToolContract } from "../apps/orvlet-cli/packages/contracts/src/model/index.ts";
import {
  FORK_INSTRUCTIONS_HEADER,
  FORK_UNAVAILABLE_TOOLS_PREFIX,
  applyForkPrefix,
  forkedRequestFits,
} from "../apps/orvlet-cli/packages/core/src/runtime/fork-prefix.ts";
import { subagentPromptCacheFamilyScope } from "../apps/orvlet-cli/packages/core/src/runtime/methods/runtime-model.ts";
import {
  deriveFamilyPromptCacheKey,
  derivePromptCacheKey,
  selectPromptCacheKey,
} from "../apps/orvlet-cli/packages/adapters/src/model/prompt-cache-key.ts";

const tool = (name: string): ModelToolContract => ({ name, inputSchema: { type: "object" } }) as ModelToolContract;
const parent = {
  messages: [
    { role: "system", content: "Parent system A", cacheControl: { type: "ephemeral" } },
    { role: "system", content: "Parent system B" },
    { role: "user", content: "Parent question" },
    { role: "assistant", content: "Parent looked around" },
    { role: "user", content: "Parent follow-up" },
  ] as ModelInputMessage[],
  tools: [tool("Read"), tool("Agent"), tool("TeamDispatch")],
  promptCacheScope: "sess_parent",
};
const child = {
  messages: [
    { role: "system", content: "Child subagent notes" },
    { role: "user", content: "Child task" },
    { role: "assistant", content: "Child step" },
  ] as ModelInputMessage[],
  tools: [tool("Read")],
};

test("history only: the parent's conversation follows the child's own system messages", () => {
  const out = applyForkPrefix(child, parent, { history: true, system: false, tools: false });
  assert.deepEqual(out.messages.map((message) => message.content), [
    "Child subagent notes",
    "Parent question",
    "Parent looked around",
    "Parent follow-up",
    "Child task",
    "Child step",
  ]);
  assert.deepEqual(out.tools, child.tools);
});

test("the full fork: the parent's system, history and tools verbatim, the child's system as a user message", () => {
  const out = applyForkPrefix(child, parent, { history: true, system: true, tools: true });
  assert.deepEqual(out.messages.slice(0, parent.messages.length), parent.messages, "byte-identical prefix");
  assert.equal(out.messages[parent.messages.length]!.role, "user");
  assert.equal(
    out.messages[parent.messages.length]!.content,
    `${FORK_INSTRUCTIONS_HEADER}\n\nChild subagent notes\n\n${FORK_UNAVAILABLE_TOOLS_PREFIX} Agent, TeamDispatch.`,
  );
  assert.deepEqual(out.messages.slice(parent.messages.length + 1).map((message) => message.content), ["Child task", "Child step"]);
  assert.deepEqual(out.tools, parent.tools, "the parent's exact tool definitions");
  assert.ok(!parent.messages.some((message) => String(message.content).includes("Child")), "the parent snapshot is not changed");
});

test("a mid-conversation system message of the child is kept in place", () => {
  const withReminder = { messages: [...child.messages, { role: "system", content: "Reminder" } as ModelInputMessage], tools: child.tools };
  const out = applyForkPrefix(withReminder, parent, { history: true, system: true, tools: true });
  assert.equal(out.messages.at(-1)!.content, "Reminder");
});

test("the cache key: the parent's key on prompt_cache_key providers only", () => {
  const forkRuntime = {
    config: { taskType: "subagent_child", parentSessionId: "sess_parent", agentName: "forker", forkPrefix: parent },
  } as unknown as Parameters<typeof subagentPromptCacheFamilyScope>[0];
  const scope = subagentPromptCacheFamilyScope(forkRuntime).promptCacheFamilyScope;
  assert.equal(scope, "sess_parent");
  const parentKey = derivePromptCacheKey("sess_parent", "agent_step");
  const childSessionKey = derivePromptCacheKey("sess_child", "agent_step");
  const familyKey = deriveFamilyPromptCacheKey(scope, "agent_step");
  assert.equal(familyKey, parentKey);
  assert.equal(selectPromptCacheKey("prompt_cache_key", childSessionKey, familyKey), parentKey);
  assert.equal(selectPromptCacheKey("llama-cpp-slot", childSessionKey, familyKey), childSessionKey);
  assert.equal(selectPromptCacheKey("mtplx-session-header", childSessionKey, familyKey), childSessionKey);
  assert.equal(selectPromptCacheKey(undefined, childSessionKey, familyKey), childSessionKey);
  assert.equal(deriveFamilyPromptCacheKey(scope, "session_title"), undefined, "other purposes keep their own keys");

  // Ordinary subagents keep the sibling family scope.
  const ordinary = { config: { taskType: "subagent_child", parentSessionId: "sess_parent", agentName: "general-purpose" } } as unknown as Parameters<
    typeof subagentPromptCacheFamilyScope
  >[0];
  assert.equal(subagentPromptCacheFamilyScope(ordinary).promptCacheFamilyScope, "sess_parent\u0000subagent\u0000general-purpose");
});

test("the child's own extra tools follow the parent's list, in the child's order", () => {
  const childTools = [tool("RespondToCoordinator"), tool("Read"), tool("mcp__docs__search")];
  const out = applyForkPrefix({ messages: child.messages, tools: childTools }, parent, { history: true, system: true, tools: true });
  assert.deepEqual(
    out.tools!.map((entry) => entry.name),
    ["Read", "Agent", "TeamDispatch", "RespondToCoordinator", "mcp__docs__search"],
  );
  assert.deepEqual(out.tools!.slice(0, parent.tools.length), parent.tools, "the parent's part is unchanged");
  assert.match(String(out.messages[parent.messages.length]!.content), /not available to you: Agent, TeamDispatch\./u);
});

test("the context window: 85% of the window", () => {
  assert.equal(forkedRequestFits(100_000, 200_000), true);
  assert.equal(forkedRequestFits(100_000, undefined), true, "no window known: keep the seed");
  assert.equal(forkedRequestFits(171_000, 200_000), false);
});

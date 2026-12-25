// Rows 3222/3229 (specs/external-agents.md, specs/multi-ai-chat.md): a task can be created on an
// installed external ACP agent — the delegation target a Room seat or a parallel child uses. The
// Host task service carries it through to the runtime's createSession parameter unchanged, and an
// old runtime never has it dropped silently (the support probe refuses before the create).
// Run: pnpm exec tsx --test packages/services/test/externalAgentTaskCreate.row3222.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { buildSessionCreateParams } from "../src/orvlet-agent/orvletAgentService.js";

const workspace = { workspacePath: "/work/project" };

test("a task created on an external agent carries the agent and its worktree choice", () => {
  const build = buildSessionCreateParams as unknown as (
    params: Record<string, unknown>,
    omitted?: ReadonlySet<string>,
  ) => Record<string, unknown>;
  const params = build({
    ...workspace,
    externalAgent: { agentId: "fake", useWorktree: true, nativeSessionId: "native-7" },
  });
  assert.deepEqual(params.externalAgent, { agentId: "fake", useWorktree: true, nativeSessionId: "native-7" });
  assert.equal(params.workspace !== undefined, true, "the workspace still rides on the same create");
});

test("a task without an external agent says nothing about one, and no compat retry strips it", () => {
  const build = buildSessionCreateParams as unknown as (
    params: Record<string, unknown>,
    omitted?: ReadonlySet<string>,
  ) => Record<string, unknown>;
  assert.equal("externalAgent" in build({ ...workspace }), false);
  // Even when the compatibility retry drops every optional field it knows, the external agent stays:
  // dropping it would run the built-in model on a prompt meant for that agent.
  const kept = build(
    { ...workspace, externalAgent: { agentId: "fake", useWorktree: false } },
    new Set(["persistence", "thoughtLevel", "mcpServers", "toolAllowlist", "dynamicWorkflowEnabled"]),
  );
  assert.deepEqual(kept.externalAgent, { agentId: "fake", useWorktree: false });
});

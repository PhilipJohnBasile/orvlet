// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-agent-cost.test.ts
// Per-agent token and cost ledger (specs/model-cost-and-budgets.md, "Per agent") through the real
// agent over stdio: a task whose model starts a subagent reports, in `v4/conversation/usage`, one
// row for the task's own session and one for the subagent's child session, each with its own
// requests, tokens and priced cost. Scripted, priced model on 127.0.0.1; isolated home.
import assert from "node:assert/strict";
import test from "node:test";
import { v4ConversationUsageResultSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { startProtocolAgent, type ModelStep } from "./v4-host-harness.ts";

const CHILD_MARKER = "CHILD-COST-TASK-3d7a";

test("the task's usage lists its own session and each subagent with their own tokens and cost", { timeout: 120_000 }, async () => {
  const respond = (body: Record<string, unknown>): ModelStep => {
    const sent = JSON.stringify(body.messages ?? []);
    if (sent.includes(CHILD_MARKER) && !sent.includes("Delegate the count")) return { text: "The child counted 3 files." };
    const toolResults = ((body.messages as Array<{ role: string }>) ?? []).filter((message) => message.role === "tool").length;
    if (toolResults === 0) {
      return {
        toolCall: {
          name: "Agent",
          arguments: { description: "Count files", prompt: `${CHILD_MARKER}: count the files.`, subagent_type: "general-purpose" },
        },
      };
    }
    return { text: "Parent done." };
  };
  const harness = await startProtocolAgent(respond, {
    modelProperties: { contextWindow: 200_000, promptProfile: "full", price: { inputPerMillion: 2, outputPerMillion: 10 } },
  });
  try {
    const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    await harness.host.command("sendText", sessionId, { text: "Delegate the count" });
    await harness.host.waitForAnswer(sessionId, "Parent done.", 60_000);

    const response = await harness.host.call("v4/conversation/usage", { sessionId });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    const usage = v4ConversationUsageResultSchema.parse(response.result);
    const agents = usage.agents ?? [];
    assert.equal(agents.length, 2, JSON.stringify(agents));
    const [main, child] = agents;
    assert.equal(main!.sessionId, sessionId);
    assert.equal(main!.depth, 0);
    assert.equal(main!.parentSessionId, null);
    assert.equal(child!.depth, 1);
    assert.equal(child!.parentSessionId, sessionId);
    assert.match(child!.sessionId, /subagent_agent_/u);
    // Rows name the agent by its type, never by its prompt.
    assert.equal(main!.agentType, "");
    assert.equal(child!.agentType, "general-purpose");
    assert.doesNotMatch(JSON.stringify(agents), new RegExp(CHILD_MARKER, "u"));
    // The parent made its two turn requests (spawn, answer) plus side requests such as the title;
    // the child made one.
    assert.ok(main!.requestCount >= 2, JSON.stringify(main));
    assert.equal(child!.requestCount, 1);
    for (const row of agents) {
      assert.ok(row.inputTokens > 0 && row.outputTokens > 0, JSON.stringify(row));
      const expected = ((row.inputTokens - row.cacheReadTokens) * 2 + row.cacheReadTokens * 2 + row.outputTokens * 10) / 1_000_000;
      assert.ok(row.costUsd !== null && Math.abs(row.costUsd - expected) < 1e-12, `${JSON.stringify(row)} expected ${expected}`);
      assert.equal(row.unpricedTokens, 0);
    }
    // The per-model table stays the task's own session; the child's requests are only in its row.
    assert.equal(usage.models?.reduce((sum, model) => sum + model.requestCount, 0), main!.requestCount);
  } finally {
    await harness.close();
  }
});

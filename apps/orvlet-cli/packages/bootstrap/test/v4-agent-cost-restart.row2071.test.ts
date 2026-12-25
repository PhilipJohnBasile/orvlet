// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-agent-cost-restart.row2071.test.ts
// specs/model-cost-and-budgets.md, "Showing cost" (row 2071): a task whose model started a subagent
// reports the same per-agent usage (the figures the task header totals) after the agent process is
// stopped and a new one starts on the same home. Scripted, priced model on 127.0.0.1; isolated home.
import assert from "node:assert/strict";
import test from "node:test";
import { v4ConversationUsageResultSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { summarizeTaskTotalCosts } from "@orvlet/shared/model-cost";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { FakeHost, startProtocolAgent, type ModelStep } from "./v4-host-harness.ts";

const CHILD_MARKER = "CHILD-RESTART-COST-81ac";

test("subagent spend is in the task total and the same total is read after a restart", { timeout: 180_000 }, async () => {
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
  let secondHost: FakeHost | undefined;
  let secondAgent: Promise<unknown> | undefined;
  try {
    const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    await harness.host.command("sendText", sessionId, { text: "Delegate the count" });
    await harness.host.waitForAnswer(sessionId, "Parent done.", 60_000);

    // The session-title request runs beside the turn; let every request of the task settle so the
    // ledger read here is the final one (a title request cut off by the restart is another row).
    const readUsage = async () => v4ConversationUsageResultSchema.parse((await harness.host.call("v4/conversation/usage", { sessionId })).result);
    let before = await readUsage();
    for (let stable = 0; stable < 2; ) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      const next = await readUsage();
      stable = JSON.stringify(next.agents) === JSON.stringify(before.agents) ? stable + 1 : 0;
      before = next;
    }
    const totalBefore = summarizeTaskTotalCosts(before);
    assert.ok(totalBefore && totalBefore.costUsd !== undefined);
    assert.equal(totalBefore.subagentRequestCount, 1, "the child's one request is in the total");
    const ownOnly = before.models!.reduce((sum, row) => sum + (row.costUsd ?? 0), 0);
    assert.ok(totalBefore.costUsd > ownOnly, `${totalBefore.costUsd} > ${ownOnly}: the total includes the subagent`);

    // Stop the agent process and start another on the same home (the host was killed and restarted).
    harness.host.input.end();
    await new Promise((resolve) => setTimeout(resolve, 500));
    secondHost = new FakeHost();
    secondAgent = runOrvletProtocolAgent({
      cwd: harness.home.workspace,
      env: harness.home.env,
      input: secondHost.input,
      output: secondHost.output,
      presentationSurface: "orvlet_desktop",
      version: "test",
    });
    const after = v4ConversationUsageResultSchema.parse((await secondHost.call("v4/conversation/usage", { sessionId })).result);
    const totalAfter = summarizeTaskTotalCosts(after);
    assert.deepEqual(after.agents, before.agents, "the per-agent ledger survives the restart");
    assert.equal(totalAfter?.costUsd, totalBefore.costUsd, "the same total after the restart");
    assert.equal(totalAfter?.requestCount, totalBefore.requestCount);
  } finally {
    secondHost?.input.end();
    await secondAgent?.catch(() => undefined);
    await harness.close();
  }
});

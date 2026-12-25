// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/builtin-specialist-delegation.row2374.test.ts
// specs/builtin-specialist-subagents.md through the real protocol agent: the model delegates to each built-in
// specialist; the child run offers only the specialist's tools (no Write/Edit) and returns its report to the parent.
import assert from "node:assert/strict";
import test from "node:test";
import { startProtocolAgent, type ModelStep } from "./v4-host-harness.ts";

const SPECIALISTS = ["Research", "Review", "Debug"] as const;

for (const name of SPECIALISTS) {
  test(`${name}: delegation runs a child with a read-only tool set and returns its report`, { timeout: 120_000 }, async () => {
    const childTools: string[][] = [];
    let delegated = false;
    const responder = (body: Record<string, unknown>): ModelStep => {
      const tools = ((body.tools ?? []) as { function?: { name?: string } }[]).map((tool) => tool.function?.name ?? "");
      const isParent = tools.includes("Agent");
      if (!isParent) {
        childTools.push(tools);
        return { text: `${name} report: nothing to change.` };
      }
      const last = (body.messages as { role: string }[]).at(-1);
      if (!delegated && last?.role !== "tool") {
        delegated = true;
        return { toolCall: { name: "Agent", arguments: { description: `${name} pass`, prompt: "Look around and report.", subagent_type: name } } };
      }
      return { text: "The specialist finished." };
    };
    const harness = await startProtocolAgent(responder, { modelProperties: { promptProfile: "full" } });
    try {
      const { host } = harness;
      const created = await host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
      assert.equal(created.status, "accepted", JSON.stringify(created));
      const sessionId = (created.result as { sessionId: string }).sessionId;
      await host.subscribe(sessionId);
      const sent = await host.command("sendText", sessionId, { text: `Use the ${name} specialist.` });
      assert.equal(sent.status, "accepted", JSON.stringify(sent));
      await host.waitForAnswer(sessionId, "The specialist finished.", 90_000);
      assert.ok(childTools.length > 0, "a child run reached the model");
      const offered = childTools[0]!;
      assert.ok(offered.includes("Read"), `the specialist can read: ${offered.join(",")}`);
      for (const forbidden of ["Write", "Edit", "MultiEdit", "NotebookEdit"]) assert.ok(!offered.includes(forbidden), `${name} is not offered ${forbidden}`);
    } finally {
      await harness.close();
    }
  });
}

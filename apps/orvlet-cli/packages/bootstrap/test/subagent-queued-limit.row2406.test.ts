// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/subagent-queued-limit.row2406.test.ts
// specs/subagent-limits.md, "Waiting launches" (row 2406): with ORVLET_MAX_SUBAGENTS=1 the second of two
// background subagents is queued, its Agent tool row carries a waiting line while it waits, and it
// starts once the first has finished. Real protocol agent, scripted model on 127.0.0.1, isolated home.
import assert from "node:assert/strict";
import test from "node:test";
import { startProtocolAgent, type ModelStep } from "./v4-host-harness.ts";

const FIRST = "CHILD-FIRST-2406";
const SECOND = "CHILD-SECOND-2406";

test("the second background subagent waits for a slot under ORVLET_MAX_SUBAGENTS=1 and then runs", { timeout: 120_000 }, async () => {
  const previous = process.env.ORVLET_MAX_SUBAGENTS;
  process.env.ORVLET_MAX_SUBAGENTS = "1";
  let releaseFirst: () => void = () => undefined;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const childStarts: string[] = [];
  const respond = async (body: Record<string, unknown>): Promise<ModelStep> => {
    const messages = (body.messages as Array<{ role: string; content?: unknown }>) ?? [];
    const sent = JSON.stringify(messages);
    const child = sent.includes(FIRST) && !sent.includes("Launch two") ? FIRST : sent.includes(SECOND) && !sent.includes("Launch two") ? SECOND : undefined;
    if (child) {
      if (!childStarts.includes(child)) childStarts.push(child);
      if (child === FIRST && messages.filter((message) => message.role === "tool").length === 0) await firstGate;
      return { text: `${child} done` };
    }
    const toolResults = messages.filter((message) => message.role === "tool").length;
    if (toolResults === 0) {
      return { toolCall: { name: "Agent", arguments: { description: "first", prompt: `${FIRST}: work`, subagent_type: "general-purpose", run_in_background: true } } };
    }
    if (toolResults === 1) {
      return { toolCall: { name: "Agent", arguments: { description: "second", prompt: `${SECOND}: work`, subagent_type: "general-purpose", run_in_background: true } } };
    }
    return { text: "Both launched." };
  };
  const harness = await startProtocolAgent(respond, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  try {
    const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    await harness.host.command("sendText", sessionId, { text: "Launch two background workers" });

    const waitingRow = async () => {
      const started = Date.now();
      while (Date.now() - started < 30_000) {
        const row = harness.host
          .rows(sessionId)
          .find((candidate) => candidate.kind === "toolCall" && candidate.toolName === "Agent" && (candidate.mcpProgress as { message?: string } | undefined)?.message?.startsWith("Waiting for a free subagent slot"));
        if (row) return row;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("no Agent tool row showed a waiting line");
    };
    const row = await waitingRow();
    assert.equal((row.mcpProgress as { message: string }).message, "Waiting for a free subagent slot (1 of 1 running, 1 waiting)");
    assert.deepEqual(childStarts, [FIRST], "the second child has not started while the first holds the only slot");

    releaseFirst();
    await harness.host.waitForAnswer(sessionId, "Both launched.", 60_000);
    for (let waited = 0; !childStarts.includes(SECOND) && waited < 100; waited += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(childStarts, [FIRST, SECOND], "the queued child started after the first one finished");
    const second = harness.host.rows(sessionId).filter((candidate) => candidate.kind === "toolCall" && candidate.toolName === "Agent").at(-1)!;
    assert.equal(second.mcpProgress, undefined, "the waiting line is gone once the launch settles");
  } finally {
    if (previous === undefined) delete process.env.ORVLET_MAX_SUBAGENTS;
    else process.env.ORVLET_MAX_SUBAGENTS = previous;
    releaseFirst();
    await harness.close();
  }
});

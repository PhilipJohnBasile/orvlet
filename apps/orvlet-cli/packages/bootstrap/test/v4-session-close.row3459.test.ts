import assert from "node:assert/strict";
import test from "node:test";
import { startProtocolAgent } from "./v4-host-harness.ts";

test("session/close preserves the final turn and permits normal cold resume", { timeout: 45_000 }, async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let requested = false;
  const agent = await startProtocolAgent(async (_body, index) => {
    if (index > 0) return { text: "After resume" };
    requested = true;
    await gate;
    return { text: "Before close" };
  });
  try {
    const { host, home } = agent;
    const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" } });
    assert.equal(created.status, "accepted");
    const { sessionId } = created.result as { sessionId: string };
    await host.subscribe(sessionId);
    assert.equal((await host.command("sendText", sessionId, { text: "First turn" })).status, "accepted");
    await host.waitFor(() => requested && host.control(sessionId)?.phase === "running", 15_000, "active turn");
    let closed = false;
    const closing = host.call("session/close", { sessionId }).then(response => {
      closed = true;
      return response;
    });
    await new Promise(resolve => setTimeout(resolve, 150));
    const premature = closed;
    release();
    assert.deepEqual((await closing).result, { closed: true });
    assert.equal(premature, false);
    assert.ok(host.rows(sessionId).some(row => row.kind === "assistantText" && row.text === "Before close" && row.state === "complete"));
    assert.ok((await host.call("session/read", { sessionId })).error);
    const resumed = await host.call("session/resume", {
      sessionId,
      workspace: { workspacePath: home.workspace, workspaceKey: home.workspace },
    });
    assert.equal(resumed.error, undefined);
    await host.subscribe(sessionId);
    assert.equal((await host.command("sendText", sessionId, { text: "Next turn" })).status, "accepted");
    await host.waitForAnswer(sessionId, "After resume");
  } finally {
    release();
    await agent.close();
  }
});

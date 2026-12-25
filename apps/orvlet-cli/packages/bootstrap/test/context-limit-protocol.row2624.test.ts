// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/context-limit-protocol.row2624.test.ts
// Row 2624 through the real protocol agent: switchContextLimit is accepted without baseRevision, config.contextLimit and the
// context window follow it in the conversation frames, the same value is a no-op, and null clears it.
import assert from "node:assert/strict";
import test from "node:test";
import { startProtocolAgent } from "./v4-host-harness.ts";

type Wire = { topic?: string; frame?: { payload?: { kind?: string; snapshot?: { config?: Record<string, unknown> }; deltas?: Array<{ op?: string; patch?: { config?: Record<string, unknown> } }> } } };

function latestConfig(frames: Wire[], sessionId: string): Record<string, unknown> | undefined {
  let config: Record<string, unknown> | undefined;
  for (const wire of frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = wire.frame?.payload;
    if (payload?.kind === "snapshot" && payload.snapshot?.config) config = { ...payload.snapshot.config };
    for (const delta of payload?.deltas ?? []) {
      if (delta.op === "state.updated" && delta.patch?.config) config = { ...delta.patch.config };
    }
  }
  return config;
}

test("the limit is accepted, shown in config and cleared again", { timeout: 120_000 }, async () => {
  const harness = await startProtocolAgent(() => ({ text: "Done." }));
  try {
    const { host } = harness;
    const created = await host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    const sent = await host.command("sendText", sessionId, { text: "hello", mode: "build" });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await host.waitForAnswer(sessionId, "Done.", 30_000);

    const frames = host.frames as Wire[];
    const set = await host.command("switchContextLimit", sessionId, { tokens: 8192 });
    assert.equal(set.status, "accepted", JSON.stringify(set));
    await host.waitFor(() => latestConfig(frames, sessionId)?.contextLimit === 8192, 10_000, "config.contextLimit 8192");

    const again = await host.command("switchContextLimit", sessionId, { tokens: 8192 });
    assert.equal(again.status, "noop", JSON.stringify(again));

    const cleared = await host.command("switchContextLimit", sessionId, { tokens: null });
    assert.equal(cleared.status, "accepted", JSON.stringify(cleared));
    await host.waitFor(() => latestConfig(frames, sessionId)?.contextLimit === undefined, 10_000, "config.contextLimit cleared");
  } finally {
    await harness.close();
  }
});

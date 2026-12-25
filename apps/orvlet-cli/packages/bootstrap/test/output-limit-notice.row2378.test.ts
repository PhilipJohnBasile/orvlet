// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/output-limit-notice.row2378.test.ts
// specs/output-limit-continue.md through the real protocol agent: replies that keep stopping at the model's output
// limit use up the bounded automatic continuations, and the transcript then carries an `outputLimit` notice row.
import assert from "node:assert/strict";
import test from "node:test";
import { startProtocolAgent } from "./v4-host-harness.ts";

test("a reply cut off at the output limit leaves an outputLimit notice row", { timeout: 120_000 }, async () => {
  const harness = await startProtocolAgent(() => ({ text: "partial answer", finishReason: "length" }));
  try {
    const { host } = harness;
    const created = await host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    const sent = await host.command("sendText", sessionId, { text: "write a very long answer" });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await host.waitFor(
      () => host.rows(sessionId).some((row) => row.kind === "timelineMarker" && (row.marker as { type?: string } | undefined)?.type === "outputLimit"),
      60_000,
      "the outputLimit notice row",
    );
  } finally {
    await harness.close();
  }
});

test("a normal reply leaves no outputLimit notice", { timeout: 120_000 }, async () => {
  const harness = await startProtocolAgent(() => ({ text: "All done." }));
  try {
    const { host } = harness;
    const created = await host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    await host.command("sendText", sessionId, { text: "hi" });
    await host.waitForAnswer(sessionId, "All done.", 30_000);
    assert.ok(!host.rows(sessionId).some((row) => row.kind === "timelineMarker" && (row.marker as { type?: string } | undefined)?.type === "outputLimit"));
  } finally {
    await harness.close();
  }
});

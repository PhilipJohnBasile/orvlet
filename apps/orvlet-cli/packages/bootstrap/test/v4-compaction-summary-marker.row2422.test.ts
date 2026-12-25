// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-compaction-summary-marker.row2422.test.ts
// (loads the built @orvlet/core and @orvlet/adapters: build them first after changes).
// specs/model-context-compaction.md, "Summary behind the compaction marker" (row 2422): the finished compaction
// marker row carries the summary text that replaced the older messages, without the <analysis>/<summary> markup.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { requestText, startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
const script: ModelStep[] = [];
const SUMMARY_PROMPT = "Produce a thorough handoff summary of the conversation";
const SUMMARY_TEXT = "SUMMARY-MARKER-2422: the user asked two questions and both were answered.";

before(async () => {
  harness = await startProtocolAgent((body) => {
    if (requestText(body).includes(SUMMARY_PROMPT)) {
      return { text: `<analysis>Reads.</analysis><summary>${SUMMARY_TEXT}</summary>` };
    }
    return script.shift() ?? { text: "Done." };
  });
});

after(async () => {
  await harness.close();
});

test("the finished compact marker carries the summary text, bounded and free of markup", { timeout: 120_000 }, async () => {
  const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  for (const [question, answer] of [["First question.", "First answer."], ["Second question.", "Second answer."]] as const) {
    script.push({ text: answer });
    const sent = await harness.host.command("sendText", sessionId, { text: question });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await harness.host.waitForAnswer(sessionId, answer, 30_000);
  }
  const compacted = await harness.host.command("sendText", sessionId, { text: "/compact" });
  assert.equal(compacted.status, "accepted", JSON.stringify(compacted));
  type Marker = { type?: string; status?: string; summaryText?: string; summaryRef?: string };
  const markerOf = () =>
    harness.host
      .rows(sessionId)
      .filter((row) => row.kind === "timelineMarker")
      .map((row) => row.marker as Marker)
      .find((marker) => marker.type === "compact" && marker.status === "success");
  await harness.host.waitFor(() => markerOf() !== undefined, 30_000, "the finished compaction marker");
  const marker = markerOf()!;
  assert.ok(marker.summaryText, "the marker has summary text");
  assert.ok(marker.summaryText.includes(SUMMARY_TEXT), marker.summaryText);
  assert.doesNotMatch(marker.summaryText, /<\/?(analysis|summary)>/u, "no summary markup");
  assert.ok(marker.summaryText.length <= 20_000);
  assert.ok(marker.summaryRef, "the summary message reference is still present");
});

// A reopened session (cold hydration): the timeline part carries the summary text, the durable compaction part carries
// the boundary; the replayed completed event must keep both.
test("cold hydration keeps the summary text when a durable compaction part wins the payload", async () => {
  const { synthesizeCompactPart } = await import("../src/orvlet-protocol-v4/transcript-hydration-parts.ts");
  const { buildDurableCompactPartIndex } = await import("../src/orvlet-protocol-v4/transcript-hydration-compact.ts");
  const timeline = {
    id: "p-timeline", messageID: "m1", sessionID: "s1", type: "timeline", timelineType: "context_compaction", status: "completed",
    operationId: "op-1", trigger: "manual", display: "separator", boundaryId: "b-1", summaryMessageId: "m2",
    summaryText: "SUMMARY-COLD-2422", preCompactTokenCount: 100, postCompactTokenCount: 40, time: { start: 1, end: 2 },
  };
  const durable = {
    id: "p-durable", messageID: "m1", sessionID: "s1", type: "compaction", operationId: "op-1", timelineStatus: "completed",
    boundaryId: "b-1", summaryMessageId: "m2", tail_start_id: "m0", preCompactTokenCount: 100, postCompactTokenCount: 40,
    compactBoundary: { boundaryId: "b-1" },
  };
  const messages = [{ info: { id: "m1", role: "assistant", time: { created: 1 } }, parts: [timeline, durable] }];
  const index = buildDurableCompactPartIndex(messages as never);
  const pushed: Array<{ type: string; payload: { summaryText?: string; tailStartMessageId?: string } }> = [];
  const handled = synthesizeCompactPart(timeline as never, new Set(), index, ((type: string, payload: never) => pushed.push({ type, payload })) as never, "t1");
  assert.equal(handled, true);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0]!.payload.summaryText, "SUMMARY-COLD-2422", "the summary text survives the durable payload");
  assert.equal(pushed[0]!.payload.tailStartMessageId, "m0", "the durable boundary data is still used");
});

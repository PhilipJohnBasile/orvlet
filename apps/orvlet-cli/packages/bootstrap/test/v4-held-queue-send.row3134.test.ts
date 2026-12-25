import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startProtocolAgent, type ProtocolAgentHarness } from "./v4-host-harness.ts";

function token(body: Record<string, unknown>): string {
  const messages = body.messages as Array<{ role: string; content: unknown }>;
  const content = messages.filter((message) => message.role === "user").at(-1)?.content;
  return /\[\[(\w+)\]\]/u.exec(typeof content === "string" ? content : JSON.stringify(content))?.[1] ?? "unknown";
}

function queue(harness: ProtocolAgentHarness, sessionId: string) {
  let current: { autoDrain: boolean; items: Array<{ queueItemId: string; text: string }> } | undefined;
  for (const wire of harness.host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    const snapshot = payload.snapshot as { queue?: typeof current } | undefined;
    if (snapshot?.queue) current = snapshot.queue;
    for (const delta of (payload.deltas ?? []) as Array<{ patch?: { queue?: typeof current } }>) {
      if (delta.patch?.queue) current = delta.patch.queue;
    }
  }
  return current;
}

for (const disposition of ["resumeQueueAndSend", "keepQueueAndSend"] as const) {
  test(`${disposition}: a new message runs once, preserving held order and explicit keep semantics`, { timeout: 60_000 }, async () => {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const harness = await startProtocolAgent(async (body) => {
      if (token(body) === "FIRST" || token(body) === "HOLDREMOVE") await barrier;
      return { text: `Answer ${token(body)}` };
    });
    try {
      const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
      assert.equal(created.status, "accepted", JSON.stringify(created));
      const sessionId = (created.result as { sessionId: string }).sessionId;
      await harness.host.subscribe(sessionId);
      assert.equal((await harness.host.command("sendText", sessionId, { text: "Question [[FIRST]]" })).status, "accepted");
      await harness.host.waitFor(() => harness.model.turnRequests.length === 1, 20_000, "first turn");
      for (const marker of ["A", "B"]) {
        assert.equal((await harness.host.command("sendText", sessionId, { text: `Question [[${marker}]]`, requestedDelivery: "queue" })).status, "accepted");
      }
      await harness.host.waitFor(() => queue(harness, sessionId)?.items.length === 2, 20_000, "two queued inputs");
      const heldIds = queue(harness, sessionId)!.items.map((item) => item.queueItemId);
      assert.equal((await harness.host.command("setAutoDrain", sessionId, { autoDrain: false }, harness.host.casBase(sessionId))).status, "accepted");
      release();
      await harness.host.waitForAnswer(sessionId, "Answer FIRST");
      assert.equal(queue(harness, sessionId)?.autoDrain, false);
      const invalid = await harness.host.command("sendText", sessionId, {
        text: "", heldQueueDisposition: "resumeQueueAndSend",
      });
      assert.notEqual(invalid.status, "accepted", JSON.stringify(invalid));
      assert.equal(queue(harness, sessionId)?.autoDrain, false, "rejected input cannot release the hold");
      const stale = await harness.host.command("sendText", sessionId, {
        text: "Question [[STALE]]", heldQueueDisposition: "resumeQueueAndSend", expectedHeldQueueItemIds: ["missing"],
      });
      assert.notEqual(stale.status, "accepted", JSON.stringify(stale));
      assert.equal(stale.reasonCode, "guard.heldQueueConfirmationStale");
      assert.equal(queue(harness, sessionId)?.autoDrain, false, "a stale queue decision cannot release the hold");
      const sent = await harness.host.command("sendText", sessionId, {
        text: "Question [[NEW]]", heldQueueDisposition: disposition, expectedHeldQueueItemIds: heldIds,
      });
      assert.equal(sent.status, "accepted", JSON.stringify(sent));
      await harness.host.waitForAnswer(sessionId, disposition === "resumeQueueAndSend" ? "Answer B" : "Answer NEW");
      await delay(200);
      assert.deepEqual(harness.model.turnRequests.map(token), disposition === "resumeQueueAndSend" ? ["FIRST", "NEW", "A", "B"] : ["FIRST", "NEW"]);
      assert.deepEqual(queue(harness, sessionId)?.items.map((item) => item.queueItemId), disposition === "resumeQueueAndSend" ? [] : heldIds);
    } finally {
      release();
      await harness.close();
    }
  });
}

test("Resume immediately after Stop waits for cancellation and drains once; removing the last held item clears the stale hold", { timeout: 60_000 }, async () => {
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const harness = await startProtocolAgent(async (body) => {
    if (token(body) === "FIRST" || token(body) === "HOLDREMOVE") await barrier;
    return { text: `Answer ${token(body)}`, ...(token(body) === "HOLDREMOVE" ? { streamDelaysMs: Array(25).fill(100) } : {}) };
  }, { prepareHome: async (home) => {
    if (process.env.ORVLET_ROW3134_DIAGNOSTIC_LOG_DIR) home.env.ORVLET_LOG_DIR = process.env.ORVLET_ROW3134_DIAGNOSTIC_LOG_DIR;
  } });
  try {
    const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    await harness.host.command("sendText", sessionId, { text: "Question [[FIRST]]" });
    await harness.host.waitFor(() => harness.model.turnRequests.length === 1, 20_000, "first request");
    await harness.host.command("sendText", sessionId, { text: "Question [[A]]", requestedDelivery: "queue" });
    await harness.host.command("sendText", sessionId, { text: "Question [[B]]", requestedDelivery: "queue" });
    await harness.host.waitFor(() => queue(harness, sessionId)?.items.length === 2, 20_000, "held inputs");
    const stopped = await harness.host.command("stop", sessionId, {});
    assert.equal(stopped.status, "accepted", JSON.stringify(stopped));
    let resumed = await harness.host.command("setAutoDrain", sessionId, { autoDrain: true }, harness.host.casBase(sessionId));
    // Cancellation may advance the projection between click and admission. The UI's bounded CAS
    // retry uses the authoritative revision, never repeats an accepted command.
    for (let attempt = 0; resumed.status === "stale" && attempt < 2; attempt++) {
      resumed = await harness.host.command("setAutoDrain", sessionId, { autoDrain: true }, {
        ...harness.host.casBase(sessionId), baseRevision: resumed.revisionAtDecision,
      });
    }
    release();
    assert.equal(resumed.status, "accepted", JSON.stringify(resumed));
    try {
      await harness.host.waitForAnswer(sessionId, "Answer B");
    } catch (error) {
      console.error("Resume diagnostic", JSON.stringify({ queue: queue(harness, sessionId), control: harness.host.control(sessionId), requests: harness.model.turnRequests.map(token), resumed }));
      throw error;
    }
    assert.deepEqual(harness.model.turnRequests.map(token), ["FIRST", "A", "B"]);

    // A slow streamed response leaves a real running turn in which to enqueue the removable input.
    await harness.host.command("sendText", sessionId, { text: "Question [[HOLDREMOVE]]" });
    await harness.host.waitFor(() => harness.model.turnRequests.length === 4, 20_000, "remove scenario turn started");
    await harness.host.command("sendText", sessionId, { text: "Question [[REMOVE]]", requestedDelivery: "queue" });
    await harness.host.command("setAutoDrain", sessionId, { autoDrain: false }, harness.host.casBase(sessionId));
    await harness.host.waitFor(() => queue(harness, sessionId)?.items.length === 1, 20_000, "held remove input");
    const deleted = await harness.host.command("deleteQueueItem", sessionId, { queueItemId: queue(harness, sessionId)!.items[0]!.queueItemId }, harness.host.casBase(sessionId));
    assert.equal(deleted.status, "accepted", JSON.stringify(deleted));
    await harness.host.waitFor(() => queue(harness, sessionId)?.autoDrain === true && queue(harness, sessionId)?.items.length === 0, 20_000, "empty queue releases stale hold");
    assert.deepEqual(harness.model.turnRequests.map(token), ["FIRST", "A", "B", "HOLDREMOVE"]);
  } finally {
    release();
    await harness.close();
  }
});

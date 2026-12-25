// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-queue-reorder.row1876.test.ts
// Row 1876 (specs/queued-prompts.md): queued follow-ups can be reordered (the drag-and-drop drop sends
// reorderQueueItem) and edited in place, and the model receives them in the order the queue then holds.
// Real protocol agent, fake desktop Host, scripted model on 127.0.0.1.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { startProtocolAgent, type ProtocolAgentHarness } from "./v4-host-harness.ts";

type QueueItem = { queueItemId: string; text: string; kind: string };

function token(body: Record<string, unknown>): string {
  const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
  const user = messages.filter((message) => message.role === "user").at(-1);
  const content = typeof user?.content === "string" ? user.content : JSON.stringify(user?.content ?? "");
  return /\[\[(\w+)\]\]/u.exec(content)?.[1] ?? "unknown";
}

let harness: ProtocolAgentHarness;
let releaseFirstTurn!: () => void;
const firstTurnReleased = new Promise<void>((resolve) => (releaseFirstTurn = resolve));

before(async () => {
  harness = await startProtocolAgent(async (body, index) => {
    if (index === 0) await firstTurnReleased;
    return { text: `Answer ${token(body)}` };
  });
});

after(async () => {
  releaseFirstTurn();
  await harness.close();
});

function queue(sessionId: string): QueueItem[] {
  let items: QueueItem[] = [];
  for (const wire of harness.host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    const snapshot = payload.snapshot as { queue?: { items: QueueItem[] } } | undefined;
    if (payload.kind === "snapshot" && snapshot?.queue) items = snapshot.queue.items;
    for (const delta of (payload.deltas ?? []) as Array<Record<string, unknown>>) {
      const patch = (delta as { patch?: { queue?: { items: QueueItem[] } } }).patch;
      if (delta.op === "state.updated" && patch?.queue) items = patch.queue.items;
    }
  }
  return items;
}

test("a dragged queued follow-up moves, an edited one keeps its place, and the model sees the new order", { timeout: 90_000 }, async () => {
  const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
  assert.equal(created.status, "accepted", JSON.stringify(created));
  const sessionId = (created.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  const first = await harness.host.command("sendText", sessionId, { text: "Question [[FIRST]]" });
  assert.equal(first.status, "accepted", JSON.stringify(first));
  await harness.host.waitFor(() => harness.model.turnRequests.length === 1, 20_000, "the first turn to reach the model");
  for (const name of ["ALPHA", "BRAVO", "CHARLIE"]) {
    const sent = await harness.host.command("sendText", sessionId, { text: `Question [[${name}]]`, requestedDelivery: "queue" });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
  }
  await harness.host.waitFor(() => queue(sessionId).length === 3, 20_000, "three queued follow-ups");
  const [alpha, bravo, charlie] = queue(sessionId);

  // Drop CHARLIE before ALPHA.
  const moved = await harness.host.command(
    "reorderQueueItem",
    sessionId,
    { queueItemId: charlie!.queueItemId, beforeQueueItemId: alpha!.queueItemId },
    harness.host.casBase(sessionId),
  );
  assert.equal(moved.status, "accepted", JSON.stringify(moved));
  await harness.host.waitFor(() => queue(sessionId)[0]?.queueItemId === charlie!.queueItemId, 20_000, "CHARLIE to lead the queue");
  assert.deepEqual(queue(sessionId).map((item) => item.queueItemId), [charlie!.queueItemId, alpha!.queueItemId, bravo!.queueItemId]);

  // Edit BRAVO in place: it keeps the last position with the new text.
  const edited = await harness.host.command(
    "editQueueItem",
    sessionId,
    { queueItemId: bravo!.queueItemId, newText: "Question [[BRAVOEDITED]]" },
    harness.host.casBase(sessionId),
  );
  assert.equal(edited.status, "accepted", JSON.stringify(edited));
  await harness.host.waitFor(() => queue(sessionId).at(-1)?.text === "Question [[BRAVOEDITED]]", 20_000, "the edited text");
  assert.deepEqual(queue(sessionId).map((item) => item.queueItemId), [charlie!.queueItemId, alpha!.queueItemId, bravo!.queueItemId]);

  releaseFirstTurn();
  await harness.host.waitForAnswer(sessionId, "Answer BRAVOEDITED");
  assert.deepEqual(harness.model.turnRequests.map(token), ["FIRST", "CHARLIE", "ALPHA", "BRAVOEDITED"]);
});

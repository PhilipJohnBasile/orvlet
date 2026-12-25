// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-queue-editing.test.ts
// Editing queued prompts through the real protocol agent (fake desktop Host, scripted model on
// 127.0.0.1, isolated home). While a turn runs, prompts the user sends are queued. The desktop's
// Edit action takes a queued prompt back into the composer with deleteQueueItem (the prompt never
// reaches the model), and editQueueItem rewrites a queued prompt in place so the model receives the
// new text. Queue state is read from the conversation frames the desktop renders.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { startProtocolAgent, requestText, type ProtocolAgentHarness } from "./v4-host-harness.ts";

type QueueItem = { queueItemId: string; text: string; kind: string; dispatch: { state: string } };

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
  // The first turn waits until the test has queued and edited its follow-ups.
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

test("a queued prompt taken back for editing never reaches the model; an edited one is sent as edited", { timeout: 60_000 }, async () => {
  const created = await harness.host.command("createSession", null, {
    workspaceId: harness.home.workspace,
    config: { mode: "build" },
  });
  assert.equal(created.status, "accepted", JSON.stringify(created));
  const sessionId = (created.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);

  const first = await harness.host.command("sendText", sessionId, { text: "Question [[FIRST]]" });
  assert.equal(first.status, "accepted", JSON.stringify(first));
  await harness.host.waitFor(() => harness.model.turnRequests.length === 1, 20_000, "the first turn to reach the model");

  for (const text of ["Question [[TAKENBACK]]", "Question [[ORIGINAL]]"]) {
    const sent = await harness.host.command("sendText", sessionId, { text, requestedDelivery: "queue" });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
  }
  await harness.host.waitFor(() => queue(sessionId).length === 2, 20_000, "two queued prompts");
  const [takenBack, original] = queue(sessionId);
  assert.equal(takenBack!.text, "Question [[TAKENBACK]]");
  assert.equal(original!.text, "Question [[ORIGINAL]]");
  assert.equal(takenBack!.dispatch.state, "queued");

  // Edit (take back into the composer): the desktop deletes the queued item at the revision it saw.
  const deleted = await harness.host.command(
    "deleteQueueItem",
    sessionId,
    { queueItemId: takenBack!.queueItemId },
    harness.host.casBase(sessionId),
  );
  assert.equal(deleted.status, "accepted", JSON.stringify(deleted));
  await harness.host.waitFor(() => queue(sessionId).length === 1, 20_000, "the taken-back prompt to leave the queue");
  assert.equal(queue(sessionId)[0]!.queueItemId, original!.queueItemId);
  // Edit in place: the queued prompt keeps its position with the new text.
  const edited = await harness.host.command(
    "editQueueItem",
    sessionId,
    { queueItemId: original!.queueItemId, newText: "Question [[EDITED]]" },
    harness.host.casBase(sessionId),
  );
  assert.equal(edited.status, "accepted", JSON.stringify(edited));
  await harness.host.waitFor(
    () => queue(sessionId).length === 1 && queue(sessionId)[0]!.text === "Question [[EDITED]]",
    20_000,
    "the queue to hold only the edited prompt",
  );
  // Deleting it again is a no-op, not a failure (the Edit action restores the composer either way).
  const again = await harness.host.command(
    "deleteQueueItem",
    sessionId,
    { queueItemId: takenBack!.queueItemId },
    harness.host.casBase(sessionId),
  );
  assert.equal(again.status, "noop", JSON.stringify(again));

  releaseFirstTurn();
  await harness.host.waitForAnswer(sessionId, "Answer FIRST");
  await harness.host.waitForAnswer(sessionId, "Answer EDITED");
  assert.equal(queue(sessionId).length, 0);
  const everything = harness.model.turnRequests.map(requestText).join("\n");
  assert.doesNotMatch(everything, /TAKENBACK/u);
  assert.doesNotMatch(everything, /ORIGINAL/u);
  assert.deepEqual(harness.model.turnRequests.map(token), ["FIRST", "EDITED"]);
});

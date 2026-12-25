// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-queue-ordering.row1848.test.ts
// Row 1848 (specs/queued-prompts.md, "Queued input: slash commands and shell lines"): while a turn runs,
// queued input may be an ordinary prompt, a slash command or a !shell line, and each runs in order when
// the turn completes. Real protocol agent, fake desktop Host, scripted model on 127.0.0.1.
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

test("queued prompts, a !shell line and a slash command run in order when the turn completes", { timeout: 90_000 }, async () => {
  const created = await harness.host.command("createSession", null, {
    workspaceId: harness.home.workspace,
    config: { mode: "yolo" },
  });
  assert.equal(created.status, "accepted", JSON.stringify(created));
  const sessionId = (created.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);

  const first = await harness.host.command("sendText", sessionId, { text: "Question [[FIRST]]" });
  assert.equal(first.status, "accepted", JSON.stringify(first));
  await harness.host.waitFor(() => harness.model.turnRequests.length === 1, 20_000, "the first turn to reach the model");

  const lines = ["Question [[SECOND]]", "!echo queued-shell-output-1848", "/reset-cache", "Question [[THIRD]]"];
  for (const text of lines) {
    const sent = await harness.host.command("sendText", sessionId, { text, requestedDelivery: "queue" });
    assert.equal(sent.status, "accepted", `${text}: ${JSON.stringify(sent)}`);
  }
  await harness.host.waitFor(() => queue(sessionId).length === 4, 20_000, "the four queued inputs");
  assert.deepEqual(queue(sessionId).map((item) => item.text), lines, "the queue holds them in the order typed");

  releaseFirstTurn();
  await harness.host.waitForAnswer(sessionId, "Answer FIRST");
  await harness.host.waitForAnswer(sessionId, "Answer THIRD");
  assert.equal(queue(sessionId).length, 0);

  // The conversation shows them in the order they were queued: SECOND, the shell line (its output joined
  // the model's next request), the slash command (a context-reloaded notice row), then THIRD.
  const rows = harness.host.rows(sessionId).map((row) => JSON.stringify(row));
  const at = (needle: string) => rows.findIndex((row) => row.includes(needle));
  const second = at("Question [[SECOND]]");
  const shell = at("echo queued-shell-output-1848");
  const slash = at("context-reloaded:");
  const third = at("Question [[THIRD]]");
  assert.ok(second >= 0 && shell > second && slash > shell && third > slash, JSON.stringify({ second, shell, slash, third }));
  const turns = harness.model.turnRequests.map(requestText);
  assert.ok(turns.length >= 3, "FIRST, SECOND and the later queued input each reached the model");
  assert.ok(!turns[1]!.includes("queued-shell-output-1848"), "the shell output did not reach the model before it ran");
  assert.ok(turns.at(-1)!.includes("queued-shell-output-1848"), "the shell output reached the model once it had run");
  assert.ok(turns.at(-1)!.includes("Question [[THIRD]]"), "the last request carries THIRD after the shell output");
});

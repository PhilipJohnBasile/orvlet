// Row 2555 (specs/session-auto-reconnect.md): prompts queued behind a running turn survive a
// runtime restart. The first agent process dies mid-turn; a second agent process on the same home
// resumes the session, restores the queue under its original ids (nothing is discarded), and the
// normal auto-drain sends the queued prompts in order without any further command. Real protocol
// runtime, scripted loopback model, in-memory stdio; no Electron or network.
// Run with: node --import tsx --test packages/bootstrap/test/v4-queue-restore-restart.row2555.test.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome } from "./acp-harness.ts";
import { FakeHost, requestText, startScriptedModel } from "./v4-host-harness.ts";

type QueueItem = { queueItemId: string; text: string; dispatch: { state: string } };

function queue(host: FakeHost, sessionId: string): QueueItem[] {
  let items: QueueItem[] = [];
  for (const wire of host.frames) {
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

function token(body: Record<string, unknown>): string {
  const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
  const user = messages.filter((message) => message.role === "user").at(-1);
  const content = typeof user?.content === "string" ? user.content : JSON.stringify(user?.content ?? "");
  return /\[\[(\w+)\]\]/u.exec(content)?.[1] ?? "unknown";
}

test("queued prompts are restored and drain in order after the runtime restarts mid-turn", { timeout: 120_000 }, async (t) => {
  let releaseFirstTurn!: () => void;
  const firstTurnReleased = new Promise<void>((resolve) => (releaseFirstTurn = resolve));
  const model = await startScriptedModel(async (body, index) => {
    if (index === 0) await firstTurnReleased;
    return { text: `Answer ${token(body)}` };
  });
  const home = await createAcpHome(model.port);
  // Both agents belong to one running application: this is a reconnect, not an application restart
  // (row 3134 holds the queue across a new run; v4-held-queue-restart.row3134.test.ts).
  home.env.ORVLET_APPLICATION_RUN_ID = randomUUID();
  const running: Array<{ host: FakeHost; agent: Promise<unknown> }> = [];
  t.after(async () => {
    releaseFirstTurn();
    for (const entry of running) {
      if (!entry.host.input.writableEnded) entry.host.input.end();
      await entry.agent.catch(() => undefined);
    }
    await model.close();
    await home.cleanup();
  });
  function startAgent() {
    const host = new FakeHost();
    const agent = runOrvletProtocolAgent({
      cwd: home.workspace,
      env: home.env,
      input: host.input,
      output: host.output,
      presentationSurface: "orvlet_desktop",
      version: "test",
    });
    const entry = { host, agent };
    running.push(entry);
    return entry;
  }
  const inputs = () => {
    const db = new DatabaseSync(home.env.ORVLET_SESSION_DB_PATH!, { readOnly: true });
    try {
      return db
        .prepare("select id, status, status_reason as reason from session_input order by admitted_sequence")
        .all() as Array<{ id: string; status: string; reason: string | null }>;
    } finally {
      db.close();
    }
  };

  const first = startAgent();
  const created = await first.host.command("createSession", null, {
    workspaceId: home.workspace,
    config: { mode: "build" },
  });
  assert.equal(created.status, "accepted", JSON.stringify(created));
  const sessionId = (created.result as { sessionId: string }).sessionId;
  await first.host.subscribe(sessionId);
  const running1 = await first.host.command("sendText", sessionId, { text: "Question [[FIRST]]" });
  assert.equal(running1.status, "accepted", JSON.stringify(running1));
  await first.host.waitFor(() => model.turnRequests.length === 1, 20_000, "the first turn to reach the model");
  for (const text of ["Question [[SECOND]]", "Question [[THIRD]]"]) {
    const sent = await first.host.command("sendText", sessionId, { text, requestedDelivery: "queue" });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
  }
  await first.host.waitFor(() => queue(first.host, sessionId).length === 2, 20_000, "two queued prompts");
  const queuedIds = queue(first.host, sessionId).map((item) => item.queueItemId);
  assert.deepEqual(queue(first.host, sessionId).map((item) => item.dispatch.state), ["queued", "queued"]);

  // The runtime process dies while the first turn is still running (the connection drops).
  first.host.input.end();
  await first.agent.catch(() => undefined);
  releaseFirstTurn();

  const second = startAgent();
  await second.host.subscribe(sessionId);
  await second.host.waitFor(
    () => queue(second.host, sessionId).some((item) => item.text.includes("SECOND")),
    20_000,
    "the queue restored after restart",
  );
  assert.deepEqual(
    inputs().filter((row) => row.status === "discarded"),
    [],
    "no queued prompt was discarded",
  );

  // No further command: the restored queue drains by itself, in order, exactly once each.
  await second.host.waitForAnswer(sessionId, "Answer SECOND", 30_000);
  await second.host.waitForAnswer(sessionId, "Answer THIRD", 30_000);
  await second.host.waitFor(() => queue(second.host, sessionId).length === 0, 20_000, "the queue to empty");
  assert.deepEqual(model.turnRequests.map(token), ["FIRST", "SECOND", "THIRD"]);
  assert.equal(model.turnRequests.filter((body) => requestText(body).includes("SECOND")).length >= 1, true);
  assert.deepEqual(inputs().map((row) => row.status), ["promoted", "promoted", "promoted"]);
  assert.equal(queuedIds.length, 2);
});

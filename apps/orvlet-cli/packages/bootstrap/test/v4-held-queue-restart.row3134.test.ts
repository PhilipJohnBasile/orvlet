// Row 3134 (specs/session-auto-reconnect.md): a held queue, its order and its typed and attachment
// entries survive a process restart, and a new application run holds before anything can start,
// while a reconnect inside the same run keeps row 2555's drain. Two or more real protocol agents on
// one home, scripted loopback model, in-memory stdio; no Electron or network.
// Run with: node --import tsx --test packages/bootstrap/test/v4-held-queue-restart.row3134.test.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome } from "./acp-harness.ts";
import { FakeHost, requestText, startScriptedModel } from "./v4-host-harness.ts";

type QueueItem = { queueItemId: string; kind: string; text: string; attachments: Array<{ ref: string }> };
type Queue = { autoDrain: boolean; pauseReason?: string; items: QueueItem[] };

const SETTLE_MS = 750;

function queue(host: FakeHost, sessionId: string): Queue | undefined {
  let current: Queue | undefined;
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    const snapshot = payload.snapshot as { queue?: Queue } | undefined;
    if (payload.kind === "snapshot" && snapshot?.queue) current = snapshot.queue;
    for (const delta of (payload.deltas ?? []) as Array<{ op?: string; patch?: { queue?: Queue } }>) {
      if (delta.op === "state.updated" && delta.patch?.queue) current = delta.patch.queue;
    }
  }
  return current;
}

function token(body: Record<string, unknown>): string {
  const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
  const user = messages.filter((message) => message.role === "user").at(-1);
  const content = typeof user?.content === "string" ? user.content : JSON.stringify(user?.content ?? "");
  return /\[\[(\w+)\]\]/u.exec(content)?.[1] ?? "unknown";
}

function isCompactRequest(body: Record<string, unknown>): boolean {
  return requestText(body).includes("Respond with TEXT ONLY");
}

function inputStatus(home: { env: NodeJS.ProcessEnv }, id: string): string | undefined {
  const db = new DatabaseSync(home.env.ORVLET_SESSION_DB_PATH!, { readOnly: true });
  try {
    return (db.prepare("select status from session_input where id = ?").get(id) as { status: string } | undefined)?.status;
  } finally {
    db.close();
  }
}

function compactTimelinePartStatus(home: { env: NodeJS.ProcessEnv }, sessionId: string, sourceCommandId: string): string | undefined {
  const db = new DatabaseSync(home.env.ORVLET_SESSION_DB_PATH!, { readOnly: true });
  try {
    const row = db.prepare("select json_extract(data, '$.status') as status from part where session_id = ? and json_extract(data, '$.timelineType') = 'context_compaction' and json_extract(data, '$.sourceCommandId') = ? order by time_updated desc limit 1").get(sessionId, sourceCommandId) as { status: string | null } | undefined;
    return row?.status ?? undefined;
  } finally {
    db.close();
  }
}

async function waitForInputStatus(home: { env: NodeJS.ProcessEnv }, id: string, status: string): Promise<void> {
  const started = Date.now();
  while (inputStatus(home, id) !== status) {
    if (Date.now() - started > 20_000) throw new Error(`Timed out waiting for ${id} to be ${status}`);
    await delay(20);
  }
}

async function startScenario(t: TestContext) {
  let releaseFirst!: () => void;
  const firstReleased = new Promise<void>((resolve) => (releaseFirst = resolve));
  let holdCompact = false;
  let releaseCompact!: () => void;
  const compactReleased = new Promise<void>((resolve) => (releaseCompact = resolve));
  let compactRequested!: () => void;
  const compactRequestSeen = new Promise<void>((resolve) => (compactRequested = resolve));
  let compactRequestCount = 0;
  const respond = async (body: Record<string, unknown>) => {
    if (token(body) === "FIRST") await firstReleased;
    if (isCompactRequest(body)) {
      compactRequestCount += 1;
      compactRequested();
      if (holdCompact) await compactReleased;
      return { text: "Compact summary from the fixture." };
    }
    return { text: `Answer ${token(body)}` };
  };
  const model = await startScriptedModel(respond, {
    // A compaction request can be sent with or without tools depending on the model profile;
    // both paths must reach the same gate and count.
    sideResponder: (body) => (isCompactRequest(body) ? respond(body) : { text: "Fixture title" }),
  });
  const home = await createAcpHome(model.port);
  const running: Array<{ host: FakeHost; agent: Promise<unknown> }> = [];
  t.after(async () => {
    releaseFirst();
    releaseCompact();
    for (const entry of running) {
      if (!entry.host.input.writableEnded) entry.host.input.end();
      await entry.agent.catch(() => undefined);
    }
    await model.close();
    await home.cleanup();
  });
  function startAgent(applicationRunId: string, sessionDatabasePath = home.env.ORVLET_SESSION_DB_PATH) {
    const host = new FakeHost();
    const agent = runOrvletProtocolAgent({
      cwd: home.workspace,
      env: { ...home.env, ORVLET_SESSION_DB_PATH: sessionDatabasePath, ORVLET_APPLICATION_RUN_ID: applicationRunId },
      input: host.input,
      output: host.output,
      presentationSurface: "orvlet_desktop",
      version: "test",
    });
    const entry = { host, agent };
    running.push(entry);
    return entry;
  }
  async function endAgent(entry: { host: FakeHost; agent: Promise<unknown> }) {
    entry.host.input.end();
    await entry.agent.catch(() => undefined);
  }
  /** A running FIRST turn with `texts` queued behind it. */
  async function beginWithQueue(entry: { host: FakeHost }, texts: string[]) {
    const created = await entry.host.command("createSession", null, {
      workspaceId: home.workspace,
      config: { mode: "build" },
    });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await entry.host.subscribe(sessionId);
    const first = await entry.host.command("sendText", sessionId, { text: "Question [[FIRST]]" });
    assert.equal(first.status, "accepted", JSON.stringify(first));
    await entry.host.waitFor(() => model.turnRequests.length === 1, 20_000, "the first turn to reach the model");
    for (const text of texts) {
      const sent = await entry.host.command("sendText", sessionId, { text, requestedDelivery: "queue" });
      assert.equal(sent.status, "accepted", JSON.stringify(sent));
    }
    await entry.host.waitFor(
      () => queue(entry.host as FakeHost, sessionId)?.items.length === texts.length,
      20_000,
      "the queued inputs",
    );
    return sessionId;
  }
  async function stopAndHold(host: FakeHost, sessionId: string) {
    const stopped = await host.command("stop", sessionId, {});
    assert.equal(stopped.status, "accepted", JSON.stringify(stopped));
    await host.waitFor(() => queue(host, sessionId)?.pauseReason === "stopped", 20_000, "Stop to hold the queue");
  }
  /** Subscribes and proves the restored queue is held and nothing reached the model. */
  async function assertHeldAfterRestart(host: FakeHost, sessionId: string, ids: string[], pauseReason: string) {
    const requestsBefore = model.turnRequests.length;
    await host.subscribe(sessionId);
    await host.waitFor(() => queue(host, sessionId)?.items.length === ids.length, 20_000, "the restored queue");
    await delay(SETTLE_MS);
    const restored = queue(host, sessionId)!;
    assert.equal(restored.autoDrain, false, "the restored queue is held");
    assert.equal(restored.pauseReason, pauseReason);
    assert.deepEqual(restored.items.map((item) => item.queueItemId), ids, "same ids, same order");
    assert.equal(model.turnRequests.length, requestsBefore, "nothing started");
  }
  async function resume(host: FakeHost, sessionId: string) {
    const resumed = await host.command("setAutoDrain", sessionId, { autoDrain: true }, host.casBase(sessionId));
    assert.equal(resumed.status, "accepted", JSON.stringify(resumed));
  }
  return {
    assertHeldAfterRestart, beginWithQueue, compactRequests: () => compactRequestCount, endAgent,
    holdCompactRequests: () => { holdCompact = true; }, home, model, releaseCompact, releaseFirst,
    resume, startAgent, stopAndHold, waitForCompactRequest: () => compactRequestSeen,
  };
}

test("a Stop-held queue stays held across an application restart and Resume sends it once", { timeout: 120_000 }, async (t) => {
  const s = await startScenario(t);
  const first = s.startAgent(randomUUID());
  const sessionId = await s.beginWithQueue(first, ["Question [[ALPHA]]", "Question [[BRAVO]]"]);
  const ids = queue(first.host, sessionId)!.items.map((item) => item.queueItemId);
  await s.stopAndHold(first.host, sessionId);
  await s.endAgent(first);

  const second = s.startAgent(randomUUID());
  await s.assertHeldAfterRestart(second.host, sessionId, ids, "stopped");

  await s.resume(second.host, sessionId);
  await second.host.waitForAnswer(sessionId, "Answer BRAVO", 30_000);
  await second.host.waitFor(() => queue(second.host, sessionId)?.items.length === 0, 20_000, "the queue to empty");
  assert.deepEqual(s.model.turnRequests.map(token), ["FIRST", "ALPHA", "BRAVO"]);
});

test("a Stop-held queue also stays held across a reconnect in the same run", { timeout: 120_000 }, async (t) => {
  const s = await startScenario(t);
  const runId = randomUUID();
  const first = s.startAgent(runId);
  const sessionId = await s.beginWithQueue(first, ["Question [[ALPHA]]"]);
  const ids = queue(first.host, sessionId)!.items.map((item) => item.queueItemId);
  await s.stopAndHold(first.host, sessionId);
  await s.endAgent(first);

  const second = s.startAgent(runId);
  await s.assertHeldAfterRestart(second.host, sessionId, ids, "stopped");
});

test("with no Stop, a new application run holds, and that hold survives a later reconnect", { timeout: 120_000 }, async (t) => {
  const s = await startScenario(t);
  const first = s.startAgent(randomUUID());
  const sessionId = await s.beginWithQueue(first, ["Question [[ALPHA]]", "Question [[BRAVO]]"]);
  const ids = queue(first.host, sessionId)!.items.map((item) => item.queueItemId);
  await s.endAgent(first);

  const secondRun = randomUUID();
  const second = s.startAgent(secondRun);
  await s.assertHeldAfterRestart(second.host, sessionId, ids, "manual");
  await s.endAgent(second);

  const third = s.startAgent(secondRun);
  await s.assertHeldAfterRestart(third.host, sessionId, ids, "manual");

  await s.resume(third.host, sessionId);
  await third.host.waitForAnswer(sessionId, "Answer BRAVO", 30_000);
  assert.deepEqual(s.model.turnRequests.map(token), ["FIRST", "ALPHA", "BRAVO"]);
});

test("with no Stop, a reconnect in the same run still drains by itself (row 2555)", { timeout: 120_000 }, async (t) => {
  const s = await startScenario(t);
  const runId = randomUUID();
  const first = s.startAgent(runId);
  const sessionId = await s.beginWithQueue(first, ["Question [[ALPHA]]", "Question [[BRAVO]]"]);
  await s.endAgent(first);

  const second = s.startAgent(runId);
  await second.host.subscribe(sessionId);
  await second.host.waitForAnswer(sessionId, "Answer BRAVO", 30_000);
  await second.host.waitFor(() => queue(second.host, sessionId)?.items.length === 0, 20_000, "the queue to empty");
  assert.deepEqual(s.model.turnRequests.map(token), ["FIRST", "ALPHA", "BRAVO"]);
});

test("a reordered queue keeps its ids and order across an application restart", { timeout: 120_000 }, async (t) => {
  const s = await startScenario(t);
  const first = s.startAgent(randomUUID());
  const sessionId = await s.beginWithQueue(first, ["Question [[ALPHA]]", "Question [[BRAVO]]", "Question [[CHARLIE]]"]);
  const [alpha, bravo, charlie] = queue(first.host, sessionId)!.items.map((item) => item.queueItemId);
  const moved = await first.host.command(
    "reorderQueueItem",
    sessionId,
    { queueItemId: charlie, beforeQueueItemId: alpha },
    first.host.casBase(sessionId),
  );
  assert.equal(moved.status, "accepted", JSON.stringify(moved));
  await first.host.waitFor(
    () => queue(first.host, sessionId)?.items[0]?.queueItemId === charlie,
    20_000,
    "the reorder",
  );
  await s.stopAndHold(first.host, sessionId);
  await s.endAgent(first);

  const second = s.startAgent(randomUUID());
  await s.assertHeldAfterRestart(second.host, sessionId, [charlie!, alpha!, bravo!], "stopped");

  await s.resume(second.host, sessionId);
  await second.host.waitForAnswer(sessionId, "Answer BRAVO", 30_000);
  assert.deepEqual(s.model.turnRequests.map(token), ["FIRST", "CHARLIE", "ALPHA", "BRAVO"]);
});

test("attachment, /compact and /goal entries return held, in order, and run after Resume", { timeout: 120_000 }, async (t) => {
  const s = await startScenario(t);
  const first = s.startAgent(randomUUID());
  const attachmentPath = join(s.home.workspace, "held-notes.txt");
  const attachmentBody = "HELD-ATTACHMENT-BODY";
  await writeFile(attachmentPath, attachmentBody);
  const sessionId = await s.beginWithQueue(first, ["Question [[ALPHA]]"]);
  const attachment = { ref: attachmentPath, fileName: "held-notes.txt", mime: "text/plain", bytes: attachmentBody.length };
  const withAttachment = await first.host.command("sendText", sessionId, {
    text: "Question [[ATTACHED]]",
    requestedDelivery: "queue",
    attachments: [attachment],
  });
  assert.equal(withAttachment.status, "accepted", JSON.stringify(withAttachment));
  const compact = await first.host.command("compact", sessionId, {});
  assert.equal(compact.status, "accepted", JSON.stringify(compact));
  const goal = await first.host.command("sendGoalCommand", sessionId, { text: "Finish [[GOAL]]" });
  assert.equal(goal.status, "accepted", JSON.stringify(goal));
  await first.host.waitFor(() => queue(first.host, sessionId)?.items.length === 4, 20_000, "four queued inputs");
  const before = queue(first.host, sessionId)!.items;
  assert.deepEqual(before.map((item) => item.kind), ["sendText", "sendText", "compact", "sendGoalCommand"]);
  const neverStartedCompactId = before[2]!.queueItemId;
  await first.host.waitFor(
    () => inputStatus(s.home, neverStartedCompactId) === "admitted",
    20_000,
    "the durable compact input",
  );
  assert.equal(
    inputStatus(s.home, neverStartedCompactId),
    "admitted",
    "a compact that never started is not consumed",
  );
  await s.stopAndHold(first.host, sessionId);
  await s.endAgent(first);

  const second = s.startAgent(randomUUID());
  await s.assertHeldAfterRestart(second.host, sessionId, before.map((item) => item.queueItemId), "stopped");
  const restored = queue(second.host, sessionId)!.items;
  assert.deepEqual(restored.map((item) => item.kind), ["sendText", "sendText", "compact", "sendGoalCommand"]);
  assert.deepEqual(restored.map((item) => item.text), before.map((item) => item.text));
  assert.deepEqual(restored[1]!.attachments, before[1]!.attachments, "attachment references are kept");
  assert.equal(restored[1]!.attachments[0]?.ref, attachmentPath);

  await s.resume(second.host, sessionId);
  await second.host.waitFor(() => queue(second.host, sessionId)?.items.length === 0, 60_000, "every entry to leave the queue");
  const attached = s.model.turnRequests.filter((body) => token(body) === "ATTACHED");
  assert.equal(attached.length, 1, "the attachment prompt ran once");
  assert.ok(requestText(attached[0]!).includes(attachmentBody), "the model received the attachment content");
  assert.equal(s.model.turnRequests.filter((body) => token(body) === "ALPHA").length, 1);
});

function compactMarkerIsSuccess(host: FakeHost, sessionId: string): boolean {
  return host.rows(sessionId).some(
    (row) =>
      row.kind === "timelineMarker" &&
      (row.marker as { type?: string; status?: string }).type === "compact" &&
      (row.marker as { status?: string }).status === "success",
  );
}

async function queueCompact(entry: { host: FakeHost }, sessionId: string, commandId: string): Promise<string> {
  const compactInputId = `queue_${commandId}`;
  const ack = await entry.host.command("compact", sessionId, {}, { commandId });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  await entry.host.waitFor(
    () => queue(entry.host, sessionId)?.items.some((item) => item.queueItemId === compactInputId),
    20_000,
    "the queued compact",
  );
  return compactInputId;
}

async function assertNothingRestored(
  s: Awaited<ReturnType<typeof startScenario>>,
  sessionId: string,
  requestsBeforeRestart: number,
  sessionDatabasePath?: string,
): Promise<void> {
  const second = s.startAgent(randomUUID(), sessionDatabasePath);
  await second.host.subscribe(sessionId);
  await second.host.waitFor(() => queue(second.host, sessionId) !== undefined, 20_000, "the conversation to hydrate");
  await delay(SETTLE_MS);
  assert.deepEqual(queue(second.host, sessionId)?.items ?? [], [], "no queue input is restored");
  assert.equal(s.model.turnRequests.length, requestsBeforeRestart, "no model request is replayed");
}

test("a queued compact that completed before the restart is not restored or run again", { timeout: 120_000 }, async (t) => {
  const s = await startScenario(t);
  const first = s.startAgent(randomUUID());
  const sessionId = await s.beginWithQueue(first, ["Question [[ALPHA]]", "Question [[BRAVO]]"]);
  const commandId = randomUUID();
  const compactInputId = await queueCompact(first, sessionId, commandId);
  s.releaseFirst();
  await first.host.waitFor(() => compactMarkerIsSuccess(first.host, sessionId), 30_000, "the compact to complete");
  await first.host.waitFor(() => queue(first.host, sessionId)?.items.length === 0, 20_000, "the queue to empty");
  assert.equal(s.compactRequests(), 1, "the compact ran once");
  await s.endAgent(first);
  await assertNothingRestored(s, sessionId, s.model.turnRequests.length);
  assert.equal(s.compactRequests(), 1, "the compact did not run again");
  assert.equal(inputStatus(s.home, compactInputId), "promoted", "the completed compact stays durably terminal");
});

test("a started-only durable compact snapshot is not restored or repeated on restart", { timeout: 120_000 }, async (t) => {
  const s = await startScenario(t);
  s.holdCompactRequests();
  const first = s.startAgent(randomUUID());
  const sessionId = await s.beginWithQueue(first, ["Question [[ALPHA]]", "Question [[BRAVO]]"]);
  const commandId = randomUUID();
  const compactInputId = await queueCompact(first, sessionId, commandId);
  s.releaseFirst();
  await s.waitForCompactRequest();
  await first.host.waitFor(
    () => compactTimelinePartStatus(s.home, sessionId, commandId) === "started",
    20_000,
    "durable compact start evidence",
  );
  assert.equal(inputStatus(s.home, compactInputId), "admitted", "a start alone does not claim a terminal compact");
  // Capture the durable crash boundary while the model request is still held. Shutdown of the
  // original in-process agent may persist interruption; the restarted agent reads this earlier
  // SQLite snapshot instead, which contains only started evidence and an admitted input.
  const snapshotPath = join(s.home.home, "compact-started-snapshot.db");
  const database = new DatabaseSync(s.home.env.ORVLET_SESSION_DB_PATH!, { readOnly: true });
  try {
    await backup(database, snapshotPath);
  } finally {
    database.close();
  }
  const snapshotHome = { env: { ...s.home.env, ORVLET_SESSION_DB_PATH: snapshotPath } };
  await s.endAgent(first);
  s.releaseCompact();
  assert.equal(inputStatus(snapshotHome, compactInputId), "admitted");
  assert.equal(compactTimelinePartStatus(snapshotHome, sessionId, commandId), "started");
  const compactRequestsBeforeRestart = s.compactRequests();
  await assertNothingRestored(s, sessionId, s.model.turnRequests.length, snapshotPath);
  assert.equal(s.compactRequests(), compactRequestsBeforeRestart, "no tools-free or tools-bearing compact request is replayed");
  assert.equal(compactTimelinePartStatus(snapshotHome, sessionId, commandId), "interrupted", "recovery retains the exact original source command id");
  await waitForInputStatus(snapshotHome, compactInputId, "promoted");
  assert.equal(inputStatus(snapshotHome, compactInputId), "promoted", "the started compact is durably terminal");
});

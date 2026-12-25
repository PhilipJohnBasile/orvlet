// Run with: pnpm exec tsx --test packages/services/test/appControlIdempotencyAndColdRead.row3324.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { OrvletTaskMeta, OrvletWorkspaceRef } from "@orvlet/shared";
import {
  AppControlIdempotencyCache,
  buildCrossSessionMessageSource,
  createAppControlHost,
  decorateUnsettledCallError,
  describeUnsettledCall,
  readTaskMessagesCold,
  resolveAppControlRequestId,
  resolveCrossSessionMessageSourceLabel,
  type AppControlTaskService,
} from "../src/session/appControlHost.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");

const LOCAL_PATH = "/Users/me/projects/orvlet";
const REMOTE_ID = "remote:ssh:builder:/Users/me/projects/orvlet";
const localWorkspace: OrvletWorkspaceRef = { workspacePath: LOCAL_PATH, workspaceKey: LOCAL_PATH };
const remoteWorkspace: OrvletWorkspaceRef = {
  workspacePath: LOCAL_PATH,
  workspaceIdentity: REMOTE_ID,
  workspaceKey: REMOTE_ID,
};

function makeMeta(taskId: string, extra: Partial<OrvletTaskMeta> = {}): OrvletTaskMeta {
  return { taskId, title: `Task ${taskId}`, workspacePath: LOCAL_PATH, updatedAt: 10, ...extra } as OrvletTaskMeta;
}

function createFakeTaskService(options: {
  open?: OrvletTaskMeta[];
  onCreateTask?: () => Promise<OrvletTaskMeta> | OrvletTaskMeta;
  onDeliver?: () => Promise<"accepted" | "held"> | "accepted" | "held";
} = {}) {
  let createCount = 0;
  let sendCount = 0;
  let deliverCount = 0;
  const service: AppControlTaskService = {
    async listTasks() {
      return options.open ?? [];
    },
    async listPinnedTasks() {
      return [];
    },
    async listArchivedTasks() {
      return [];
    },
    async createTask() {
      createCount += 1;
      if (options.onCreateTask) return await options.onCreateTask();
      return makeMeta(`created_${createCount}`, { title: "" });
    },
    async renameTask(params) {
      return makeMeta(params.taskId, { title: params.title });
    },
    async setTaskTags(params) {
      return makeMeta(params.taskId, { tags: params.tags });
    },
    async setTaskPinned(params) {
      return makeMeta(params.taskId);
    },
    async archiveTask(params) {
      return makeMeta(params.taskId);
    },
    async unarchiveTask(params) {
      return makeMeta(params.taskId);
    },
    async setTaskCompleted(params) {
      return makeMeta(params.taskId);
    },
    async recordAppControlWorkerGate(params) {
      return makeMeta(params.taskId);
    },
    async completeAppControlWorker(params) {
      return makeMeta(params.taskId);
    },
    async sendPrompt() {
      sendCount += 1;
    },
    async deleteTask() {},
    async getCrossSessionMessagePolicy() {
      return "hold";
    },
    async setCrossSessionMessagePolicy() {},
    async listPendingCrossSessionMessages() {
      return [];
    },
    async deliverCrossSessionMessage() {
      deliverCount += 1;
      return options.onDeliver ? await options.onDeliver() : "accepted";
    },
    async resolvePendingCrossSessionMessage() {
      return "accepted";
    },
    async waitForCrossSessionTaskIdle() {
      return "idle";
    },
  };
  return {
    service,
    counts: () => ({ createCount, sendCount, deliverCount }),
  };
}

test("resolveAppControlRequestId derives retryOf ?? toolCallId and never requires model-invented IDs", () => {
  assert.equal(resolveAppControlRequestId({ retryOf: "call-1", toolCallId: "call-2" }), "call-1");
  assert.equal(resolveAppControlRequestId({ retryOf: "  ", toolCallId: "call-2" }), "call-2");
  assert.equal(resolveAppControlRequestId({ requestId: "req-3" }), "req-3");
  assert.ok(resolveAppControlRequestId({}).length > 10);
});

test("start_task and message_task deduplicate retries (including after caller timeout/cancel) and reject payload conflicts", async () => {
  let releaseCreate!: () => void;
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });

  const { service, counts } = createFakeTaskService({
    open: [makeMeta("sender"), makeMeta("sibling")],
    onCreateTask: async () => {
      await createGate;
      return makeMeta("task-once", { title: "" });
    },
  });

  const host = createAppControlHost({
    tasks: () => service,
    emit: () => {},
  });

  // First call starts admitting on Host, then caller cancels mid-flight.
  const ac = new AbortController();
  const firstPromise = host.handle({
    workspace: localWorkspace,
    sessionId: "sender",
    toolCallId: "tc-start-1",
    signal: ac.signal,
    operation: { kind: "start_task", prompt: "Audit parser", title: "Parser audit", open: false },
  });
  ac.abort();
  const cancelledResult = await firstPromise;
  assert.equal(cancelledResult.ok, false);
  assert.ok(
    cancelledResult.message.includes("[idempotency_key: tc-start-1]"),
    `expected unsettled idempotency key in error: ${cancelledResult.message}`,
  );

  // Underlying Host admission finishes, then caller retries using retryOf from the error message.
  releaseCreate();
  const retryResult = await host.handle({
    workspace: localWorkspace,
    sessionId: "sender",
    toolCallId: "tc-start-2",
    retryOf: "tc-start-1",
    operation: { kind: "start_task", prompt: "Audit parser", title: "Parser audit", open: false },
  });
  assert.equal(retryResult.ok, true);
  assert.equal((retryResult as { task?: { taskId: string } }).task?.taskId, "task-once");
  assert.equal(counts().createCount, 1, "must NOT spawn a duplicate task on retry");
  assert.equal(counts().sendCount, 1, "must NOT resend first prompt on retry");

  // Reusing the same retryOf with a different prompt fails closed with idempotency conflict.
  const conflictResult = await host.handle({
    workspace: localWorkspace,
    sessionId: "sender",
    toolCallId: "tc-start-3",
    retryOf: "tc-start-1",
    operation: { kind: "start_task", prompt: "Different prompt", open: false },
  });
  assert.equal(conflictResult.ok, false);
  assert.equal((conflictResult as { code: string }).code, "refused");
  assert.match(conflictResult.message, /Idempotency conflict/i);

  // message_task retry with retryOf also deduplicates cleanly.
  const msg1 = await host.handle({
    workspace: localWorkspace,
    sessionId: "sender",
    toolCallId: "tc-msg-1",
    operation: { kind: "message_task", taskId: "sibling", messageId: "m1", message: "Check tests" },
  });
  const msg2 = await host.handle({
    workspace: localWorkspace,
    sessionId: "sender",
    toolCallId: "tc-msg-2",
    retryOf: "tc-msg-1",
    operation: { kind: "message_task", taskId: "sibling", messageId: "m1", message: "Check tests" },
  });
  assert.equal(msg1.ok, true);
  assert.deepEqual(msg2, msg1);
  assert.equal(counts().deliverCount, 1, "must NOT deliver duplicate cross-session message on retry");

  host.dispose();
});

test("AppControlIdempotencyCache enforces TTL expiration, bounded capacity, and error-cloning describeUnsettledCall", async () => {
  let clock = 1_000;
  const cache = new AppControlIdempotencyCache({ ttlMs: 5_000, maxEntries: 2, now: () => clock });
  let runs = 0;

  const op = (prompt: string) => ({ kind: "start_task" as const, prompt, open: false });
  await cache.execute({
    workspaceKey: LOCAL_PATH,
    sessionId: "s1",
    operation: op("a"),
    requestId: "r1",
    run: async () => {
      runs += 1;
      return { ok: true, message: `run-${runs}` };
    },
  });
  await cache.execute({
    workspaceKey: LOCAL_PATH,
    sessionId: "s1",
    operation: op("b"),
    requestId: "r2",
    run: async () => {
      runs += 1;
      return { ok: true, message: `run-${runs}` };
    },
  });
  // Capacity=2 evicts r1 when r3 arrives.
  await cache.execute({
    workspaceKey: LOCAL_PATH,
    sessionId: "s1",
    operation: op("c"),
    requestId: "r3",
    run: async () => {
      runs += 1;
      return { ok: true, message: `run-${runs}` };
    },
  });
  assert.equal(cache.size, 2);

  // Advancing past TTL expires remaining entries.
  clock += 10_000;
  assert.equal(cache.size, 0);

  // decorateUnsettledCallError appends [idempotency_key: ...] without mutating original error.
  const original = new Error("Tool execution timed out after 60000ms");
  const decorated = decorateUnsettledCallError(original, {
    operationKind: "start_task",
    requestId: "tc-timeout-9",
    reason: "timeout",
  });
  assert.equal(original.message, "Tool execution timed out after 60000ms");
  assert.ok(decorated.message.includes("[idempotency_key: tc-timeout-9]"));
  assert.ok(
    describeUnsettledCall({ operationKind: "message_task", requestId: "tc-cancel-7", reason: "cancelled" }).includes(
      "[idempotency_key: tc-cancel-7]",
    ),
  );
});

test("readTaskMessagesCold paginates forward from read-only SQLite, filters hidden reminders, enforces workspace isolation, rejects stale cursors, and never mutates unread state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-cold-read-"));
  const dbPath = join(dir, "sessions.sqlite");
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY,
        directory TEXT NOT NULL,
        workspace_id TEXT,
        revert TEXT,
        time_updated INTEGER NOT NULL
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        sequence INTEGER,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        sequence INTEGER,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);

    db.prepare("INSERT INTO session (id, directory, workspace_id, revert, time_updated) VALUES (?, ?, ?, ?, ?)").run(
      "sess-cold",
      LOCAL_PATH,
      null,
      JSON.stringify({ messageID: "m6-reverted" }),
      500,
    );

    const insertMsg = db.prepare(
      "INSERT INTO message (id, session_id, sequence, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const insertPart = db.prepare(
      "INSERT INTO part (id, message_id, session_id, sequence, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );

    // m0: hidden system prompt
    insertMsg.run("m0-sys", "sess-cold", 0, 100, 100, JSON.stringify({ role: "system" }));
    insertPart.run("p0", "m0-sys", "sess-cold", 0, 100, 100, JSON.stringify({ type: "text", text: "System prompt" }));

    // m1: hidden <system-reminder> wrapper stored as user message
    insertMsg.run("m1-rem", "sess-cold", 1, 110, 110, JSON.stringify({ role: "user", source: "runtime_mode" }));
    insertPart.run(
      "p1",
      "m1-rem",
      "sess-cold",
      0,
      110,
      110,
      JSON.stringify({ type: "text", text: "<system-reminder>\nInternal mode reminder\n</system-reminder>" }),
    );

    // m2: visible user message with artifact ref + synthetic part (synthetic part excluded)
    insertMsg.run("m2-u1", "sess-cold", 2, 120, 120, JSON.stringify({ role: "user" }));
    insertPart.run("p2a", "m2-u1", "sess-cold", 0, 120, 120, JSON.stringify({ type: "text", text: "Inspect this screenshot" }));
    insertPart.run("p2b", "m2-u1", "sess-cold", 1, 120, 120, JSON.stringify({ type: "text", text: "hidden synthetic", synthetic: true }));
    insertPart.run("p2c", "m2-u1", "sess-cold", 2, 120, 120, JSON.stringify({ type: "file", url: "orvlet-artifact://sess-cold/img-1" }));

    // m3: visible assistant reply
    insertMsg.run("m3-a1", "sess-cold", 3, 130, 130, JSON.stringify({ role: "assistant" }));
    insertPart.run("p3", "m3-a1", "sess-cold", 0, 130, 130, JSON.stringify({ type: "text", text: "Found the alignment issue." }));

    // m4: raw unannotated <system-reminder> user message (must also be filtered!)
    insertMsg.run("m4-rawrem", "sess-cold", 4, 135, 135, JSON.stringify({ role: "user" }));
    insertPart.run("p4", "m4-rawrem", "sess-cold", 0, 135, 135, JSON.stringify({ type: "text", text: "<system-reminder>\nGit branch changed\n</system-reminder>" }));

    // m5: visible second user message
    insertMsg.run("m5-u2", "sess-cold", 5, 140, 140, JSON.stringify({ role: "user" }));
    insertPart.run("p5", "m5-u2", "sess-cold", 0, 140, 140, JSON.stringify({ type: "text", text: "Apply the fix." }));

    // m6: cut off by session.revert
    insertMsg.run("m6-reverted", "sess-cold", 6, 150, 150, JSON.stringify({ role: "assistant" }));
    insertPart.run("p6", "m6-reverted", "sess-cold", 0, 150, 150, JSON.stringify({ type: "text", text: "Reverted message" }));

    db.close();

    // Forward pagination page 1 (limit=2): returns m2 and m3, skipping m0/m1/m4/m6.
    const page1 = readTaskMessagesCold({
      dbPath,
      sessionId: "sess-cold",
      workspace: localWorkspace,
      limit: 2,
    });
    assert.equal(page1.ok, true);
    if (!page1.ok) throw new Error("unreachable");
    assert.equal(page1.coldRead, true);
    assert.equal(page1.totalVisibleCount, 3);
    assert.deepEqual(
      page1.messages.map((m) => [m.id, m.role, m.text]),
      [
        ["m2-u1", "user", "Inspect this screenshot"],
        ["m3-a1", "assistant", "Found the alignment issue."],
      ],
    );
    assert.deepEqual(page1.messages[0]!.artifactRefs, ["orvlet-artifact://sess-cold/img-1"]);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextCursor, "m3-a1");

    // Page 2 using nextCursor returns m5 only (m6 excluded by revert).
    const page2 = readTaskMessagesCold({
      dbPath,
      sessionId: "sess-cold",
      workspace: localWorkspace,
      cursor: page1.nextCursor!,
      limit: 2,
    });
    assert.equal(page2.ok, true);
    if (!page2.ok) throw new Error("unreachable");
    assert.deepEqual(page2.messages.map((m) => m.id), ["m5-u2"]);
    assert.equal(page2.hasMore, false);
    assert.equal(page2.nextCursor, null);

    // Stale/unknown cursor fails explicitly rather than restarting from message 0.
    const stale = readTaskMessagesCold({
      dbPath,
      sessionId: "sess-cold",
      workspace: localWorkspace,
      cursor: "m6-reverted",
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, "stale_cursor");

    // Remote workspace with same path is refused (workspace identity isolation).
    const wrongScope = readTaskMessagesCold({
      dbPath,
      sessionId: "sess-cold",
      workspace: remoteWorkspace,
    });
    assert.equal(wrongScope.ok, false);
    assert.equal(wrongScope.code, "forbidden");

    // Database row remained completely untouched (no runtime wakeup, no time_updated change).
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    const row = verifyDb.prepare("SELECT time_updated FROM session WHERE id = ?").get("sess-cold") as { time_updated: number };
    assert.equal(row.time_updated, 500);
    verifyDb.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cross-session message source stores only sessionId and resolves titles live with safe fallback", () => {
  const source = buildCrossSessionMessageSource("sess_abc123");
  assert.deepEqual(source, { sessionId: "sess_abc123" });
  assert.equal("title" in source, false, "must never persist a stale title snapshot");

  // Resolves current live title and marks clickable when in loaded task cache.
  const resolvedLive = resolveCrossSessionMessageSourceLabel(source, (id) =>
    id === "sess_abc123" ? { title: "Generated Live Title", workspacePath: LOCAL_PATH } : undefined,
  );
  assert.deepEqual(resolvedLive, {
    label: "Generated Live Title",
    clickable: true,
    workspacePath: LOCAL_PATH,
  });

  // Unloaded/deleted source falls back to legacy title (if any) or sessionId, and stays non-clickable.
  assert.deepEqual(
    resolveCrossSessionMessageSourceLabel({ sessionId: "sess_old", title: "Legacy Title" }, () => undefined),
    { label: "Legacy Title", clickable: false },
  );
  assert.deepEqual(
    resolveCrossSessionMessageSourceLabel({ sessionId: "sess_missing" }, () => undefined),
    { label: "sess_missing", clickable: false },
  );
});

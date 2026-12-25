// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/task-read-receipt.row1840.test.ts
// Read-state receipts (ledger row 1840; specs/task-quick-actions.md, "Read-state receipts"): the Local
// Host's task index keeps one receipt per task (the first unread result and an opaque revision); changes
// carry the revision the client saw; a stale revision is a conflict that returns the current receipt;
// the receipt advances only when the state changes, and a new visible result never moves the first
// unread result of a task that is already unread. Real task index (temporary tasks-index.sqlite) and the
// real task service adapter; the same Host service the app, `orvlet read-state` and `orvlet rpc` reach.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { formatTaskReadRevision, parseTaskReadRevision, taskReadReceiptOf, taskReadReceiptSchema } from "../packages/shared/src/task-read-receipt.ts";
import { createOrvletTaskIndexSyncer } from "../packages/services/src/orvlet-agent/orvletTaskIndexSyncer.ts";
import { createOrvletTaskServiceAdapter } from "../packages/services/src/orvlet-agent/orvletTaskServiceAdapter.ts";
import { TaskIndexRepo } from "../packages/services/src/session/taskIndexRepo.ts";
import { changeTaskReadReceipt } from "../packages/ui/src/lib/taskReadReceiptClient.ts";

const WORKSPACE = "/example/project";
const REMOTE = "ssh:alpha:/example/project";

function meta(taskId: string, workspaceIdentity?: string) {
  return { taskId, traceId: `trace-${taskId}`, title: taskId, workspacePath: WORKSPACE, ...(workspaceIdentity ? { workspaceIdentity } : {}), createdAt: 1, updatedAt: 2, mode: "build" as const, provider: "orvlet" as const };
}

async function withHost(run: (ctx: { repo: TaskIndexRepo; service: ReturnType<typeof createOrvletTaskServiceAdapter>; path: string }) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-read-receipt-"));
  const path = join(dir, "tasks-index.sqlite");
  const repo = new TaskIndexRepo(path);
  const agentService = {} as never;
  const service = createOrvletTaskServiceAdapter({ orvletAgentService: agentService, taskIndexRepo: repo, taskIndexSyncer: createOrvletTaskIndexSyncer({ agentService, taskIndexRepo: repo }) });
  try {
    await run({ repo, service, path });
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const at = (taskId: string, workspaceIdentity?: string) => ({ taskId, workspacePath: WORKSPACE, ...(workspaceIdentity ? { workspaceIdentity } : {}) });

test("the receipt is validated: revisions are opaque tokens and a receipt has only its own fields", () => {
  assert.equal(formatTaskReadRevision(0), "rv1.0");
  assert.equal(parseTaskReadRevision(formatTaskReadRevision(1234)), 1234);
  assert.equal(parseTaskReadRevision("nope"), null);
  assert.ok(taskReadReceiptSchema.safeParse({ taskId: "t", state: "read", revision: "rv1.0" }).success);
  assert.equal(taskReadReceiptSchema.safeParse({ taskId: "t", state: "read", revision: "r0" }).success, false);
  assert.equal(taskReadReceiptSchema.safeParse({ taskId: "t", state: "read", revision: "rv1.0", extra: 1 }).success, false);
  assert.deepEqual(taskReadReceiptOf({ taskId: "t", unreadAt: 5, readRevision: "rv1.2" }), { taskId: "t", state: "unread", firstUnreadAt: 5, revision: "rv1.2" });
});

test("a read task becomes unread when a result is delivered; a second result keeps the first unread result and the revision", async () => {
  await withHost(async ({ repo, service }) => {
    await repo.syncTaskMeta({ meta: meta("t1") });
    const start = await service.getTaskReadReceipt(at("t1"));
    assert.deepEqual(start, { taskId: "t1", state: "read", revision: "rv1.0" });

    const first = await service.noteTaskVisibleResult(at("t1"));
    assert.equal(first.state, "unread");
    assert.ok(first.firstUnreadAt !== undefined);
    assert.notEqual(first.revision, start.revision, "delivering a result to a read task advances the receipt");

    await new Promise((done) => setTimeout(done, 5));
    const second = await service.noteTaskVisibleResult(at("t1"));
    assert.deepEqual(second, first, "a task that is already unread keeps its first unread result and its revision");
    // The earlier "mark unread" action goes the same way.
    const meta2 = await service.setTaskUnread({ ...at("t1"), unread: true });
    assert.equal(meta2.unreadAt, first.firstUnreadAt);
    assert.equal(meta2.readRevision, first.revision);
    // Unrelated changes (a rename, a pin) do not touch the receipt.
    await service.setTaskPinned({ ...at("t1"), pinned: true });
    assert.deepEqual(await service.getTaskReadReceipt(at("t1")), first);
  });
});

test("a change with the current revision is applied; a stale revision is a conflict that returns the current receipt and changes nothing", async () => {
  await withHost(async ({ repo, service }) => {
    await repo.syncTaskMeta({ meta: meta("t1") });
    const unread = await service.noteTaskVisibleResult(at("t1"));

    const read = await service.setTaskReadReceipt({ ...at("t1"), read: true, revision: unread.revision });
    assert.equal(read.status, "ok");
    assert.equal(read.receipt.state, "read");
    assert.notEqual(read.receipt.revision, unread.revision);

    // A client that still holds the old revision cannot change the task.
    const stale = await service.setTaskReadReceipt({ ...at("t1"), read: false, revision: unread.revision });
    assert.equal(stale.status, "conflict");
    assert.deepEqual(stale.receipt, read.receipt, "the conflict carries the current receipt");
    assert.deepEqual(await service.getTaskReadReceipt(at("t1")), read.receipt, "nothing changed");

    // With the revision it read, the client marks it unread again.
    const again = await service.setTaskReadReceipt({ ...at("t1"), read: false, revision: read.receipt.revision });
    assert.equal(again.status, "ok");
    assert.equal(again.receipt.state, "unread");
    assert.ok((again.receipt.firstUnreadAt ?? 0) > (unread.firstUnreadAt ?? 0), "a new unread mark is newer than the cleared one");

    // The same state again is accepted and changes nothing (no revision advance).
    const same = await service.setTaskReadReceipt({ ...at("t1"), read: false, revision: again.receipt.revision });
    assert.equal(same.status, "ok");
    assert.deepEqual(same.receipt, again.receipt);

    // A revision that is not a token this Host issued never matches.
    const forged = await service.setTaskReadReceipt({ ...at("t1"), read: true, revision: "rv1.zzz" });
    assert.equal(forged.status, "conflict");
  });
});

test("a result delivered while another client holds the old revision wins: the late 'mark read' conflicts", async () => {
  await withHost(async ({ repo, service }) => {
    await repo.syncTaskMeta({ meta: meta("t1") });
    const firstResult = await service.noteTaskVisibleResult(at("t1"));
    // The user opens the task and a client reads the receipt...
    const saw = await service.getTaskReadReceipt(at("t1"));
    assert.deepEqual(saw, firstResult);
    // ...the user reads it elsewhere, then a newer result arrives and unreads it again.
    const readElsewhere = await service.setTaskReadReceipt({ ...at("t1"), read: true, revision: saw.revision });
    assert.equal(readElsewhere.status, "ok");
    const newResult = await service.noteTaskVisibleResult(at("t1"));
    assert.equal(newResult.state, "unread");
    // The first client now marks it read with the revision it saw: conflict, the new result stays unread.
    const late = await service.setTaskReadReceipt({ ...at("t1"), read: true, revision: saw.revision });
    assert.equal(late.status, "conflict");
    assert.deepEqual(late.receipt, newResult);
  });
});

test("receipts are per task and per workspace identity: a remote task with the same path and id is another task", async () => {
  await withHost(async ({ repo, service }) => {
    await repo.syncTaskMeta({ meta: meta("same-id") });
    await repo.syncTaskMeta({ meta: meta("same-id", REMOTE) });
    await service.noteTaskVisibleResult(at("same-id"));
    assert.equal((await service.getTaskReadReceipt(at("same-id"))).state, "unread");
    assert.equal((await service.getTaskReadReceipt(at("same-id", REMOTE))).state, "read", "the remote task is untouched");
    const localRevision = (await service.getTaskReadReceipt(at("same-id"))).revision;
    const wrong = await service.setTaskReadReceipt({ ...at("same-id", REMOTE), read: false, revision: localRevision });
    assert.equal(wrong.status, "conflict", "the local task's revision is not the remote task's");
  });
});

test("the receipt survives a restart and the task list carries its revision", async () => {
  await withHost(async ({ repo, service, path }) => {
    await repo.syncTaskMeta({ meta: meta("t1") });
    await repo.syncTaskMeta({ meta: meta("t2") });
    const receipt = await service.noteTaskVisibleResult(at("t1"));
    repo.close();
    const reopened = new TaskIndexRepo(path);
    try {
      const listed = (await reopened.listTaskMetas({ workspacePath: WORKSPACE })) as Array<{ taskId: string; unreadAt?: number; readRevision?: string }>;
      const byId = new Map(listed.map((entry) => [entry.taskId, entry]));
      assert.equal(byId.get("t1")?.unreadAt, receipt.firstUnreadAt);
      assert.equal(byId.get("t1")?.readRevision, receipt.revision);
      assert.equal(byId.get("t2")?.readRevision, "rv1.0");
      assert.deepEqual(await reopened.getTaskReadReceipt(at("t1")), receipt);
    } finally {
      reopened.close();
    }
  });
});

test("the app's client sends the revision it saw and keeps what the Host answered; an older Host uses the compare-and-clear", async () => {
  await withHost(async ({ repo, service }) => {
    await repo.syncTaskMeta({ meta: meta("t1") });
    const unread = await service.noteTaskVisibleResult(at("t1"));
    const task = { ...at("t1"), unreadAt: unread.firstUnreadAt, readRevision: unread.revision };
    const read = await changeTaskReadReceipt(service, task, true);
    assert.equal(read.status, "ok");
    // The same stale view tries again: a conflict, and the receipt is the current one.
    const stale = await changeTaskReadReceipt(service, task, false);
    assert.equal(stale.status, "conflict");
    assert.equal(stale.receipt.state, "read");
    // A task whose revision is unknown (an older Host) falls back to clearing only the mark it saw.
    const calls: unknown[] = [];
    const legacy = {
      setTaskReadReceipt: async () => assert.fail("not used without a revision"),
      setTaskUnread: async (params: unknown) => {
        calls.push(params);
        return { ...meta("t9"), unreadAt: undefined };
      },
    };
    const result = await changeTaskReadReceipt(legacy as never, { ...at("t9"), unreadAt: 77 }, true);
    assert.equal(result.status, "ok");
    assert.deepEqual(calls, [{ taskId: "t9", workspacePath: WORKSPACE, unread: false, expectedUnreadAt: 77 }]);
  });
});

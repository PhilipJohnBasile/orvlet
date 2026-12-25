import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateStorageKey } from "@orvlet/shared/storage-encryption";
import { ORVLET_AGENT_PROVIDER } from "@orvlet/shared";
import {
  forgetHostStorageKey,
  registerHostStorageKey,
  writeTaskStorageGuard,
} from "../src/encryptedStorage/taskIndexCipher.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

const LOCAL = "/work/project";
const REMOTE_IDENTITY = "remote:ssh:builder:/work/project";

function task(taskId: string, workspaceIdentity?: string) {
  return {
    taskId,
    traceId: `trace-${taskId}`,
    title: taskId,
    workspacePath: LOCAL,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    createdAt: 1_000,
    updatedAt: 2_000,
    mode: "build" as const,
    provider: ORVLET_AGENT_PROVIDER,
  };
}

async function withRepo(run: (repo: TaskIndexRepo, path: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-cross-session-message-"));
  const path = join(dir, "tasks-index.sqlite");
  const repo = new TaskIndexRepo(path);
  try {
    await run(repo, path);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

async function seedPair(repo: TaskIndexRepo) {
  await repo.syncTaskMeta({ meta: task("sess_sender") });
  await repo.syncTaskMeta({ meta: task("sess_receiver") });
}

test("default hold persists across repository restart and only explicit exact-preview acceptance queues delivery", async () => {
  await withRepo(async (repo, path) => {
    await seedPair(repo);
    assert.equal(await repo.getCrossSessionMessagePolicy({ workspacePath: LOCAL, taskId: "sess_receiver" }), "hold");
    assert.deepEqual(
      await repo.receiveCrossSessionMessage({
        workspacePath: LOCAL,
        taskId: "sess_receiver",
        fromTaskId: "sess_sender",
        fromTaskTitle: "Sender task",
        messageId: "call-1",
        content: "Please review the migration.",
        createdAt: 1_001,
      }),
      { state: "held" },
    );
    assert.equal((await repo.listPendingCrossSessionMessages({ workspacePath: LOCAL, taskId: "sess_receiver" }))[0]?.content, "Please review the migration.");
    repo.close();

    const reopened = new TaskIndexRepo(path);
    try {
      const [held] = await reopened.listPendingCrossSessionMessages({ workspacePath: LOCAL, taskId: "sess_receiver" });
      assert.equal(held?.fromTaskTitle, "Sender task");
      const mismatch = await reopened.resolvePendingCrossSessionMessage({
        workspacePath: LOCAL,
        taskId: "sess_receiver",
        messageId: "call-1",
        decision: "accept",
        expectedFromTaskId: "sess_sender",
        expectedContent: "a different message",
      });
      assert.equal(mismatch.state, "preview_mismatch");
      const accepted = await reopened.resolvePendingCrossSessionMessage({
        workspacePath: LOCAL,
        taskId: "sess_receiver",
        messageId: "call-1",
        decision: "accept",
        expectedFromTaskId: "sess_sender",
        expectedContent: "Please review the migration.",
      });
      assert.equal(accepted.state, "dispatch_pending");
      assert.equal(accepted.payload?.content, "Please review the migration.");
      await reopened.completeCrossSessionMessageDispatch({ workspacePath: LOCAL, taskId: "sess_receiver", messageId: "call-1" });
      const duplicate = await reopened.resolvePendingCrossSessionMessage({
        workspacePath: LOCAL,
        taskId: "sess_receiver",
        messageId: "call-1",
        decision: "accept",
        expectedFromTaskId: "sess_sender",
        expectedContent: "Please review the migration.",
      });
      assert.equal(duplicate.state, "dispatched");
      assert.deepEqual(await reopened.listPendingCrossSessionMessages({ workspacePath: LOCAL, taskId: "sess_receiver" }), []);
    } finally {
      reopened.close();
    }
  });
});

test("accept and refuse policies are recipient-scoped and cross-workspace path matches fail closed", async () => {
  await withRepo(async (repo) => {
    await seedPair(repo);
    await repo.setCrossSessionMessagePolicy({ workspacePath: LOCAL, taskId: "sess_receiver", policy: "accept" });
    const accepted = await repo.receiveCrossSessionMessage({
      workspacePath: LOCAL,
      taskId: "sess_receiver",
      fromTaskId: "sess_sender",
      messageId: "call-accept",
      content: "Accepted message",
      createdAt: 1_001,
    });
    assert.equal(accepted.state, "dispatch_pending");
    assert.equal(accepted.payload?.content, "Accepted message");

    await repo.setCrossSessionMessagePolicy({ workspacePath: LOCAL, taskId: "sess_receiver", policy: "refuse" });
    const refused = await repo.receiveCrossSessionMessage({
      workspacePath: LOCAL,
      taskId: "sess_receiver",
      fromTaskId: "sess_sender",
      messageId: "call-refuse",
      content: "Refused message",
      createdAt: 1_002,
    });
    assert.equal(refused.state, "refused");

    await repo.syncTaskMeta({ meta: task("sess_remote", REMOTE_IDENTITY) });
    assert.equal(
      await repo.isLiveCrossSessionMessageRoute({
        workspacePath: LOCAL,
        fromTaskId: "sess_sender",
        toTaskId: "sess_remote",
      }),
      false,
    );
    const collision = await repo.receiveCrossSessionMessage({
      workspacePath: LOCAL,
      taskId: "sess_remote",
      fromTaskId: "sess_sender",
      messageId: "call-foreign",
      content: "Must not route by path",
      createdAt: 1_003,
    });
    assert.equal(collision.state, "stale_target");

    await repo.syncTaskMeta({ meta: task("sess_archived"), archived: true });
    const archived = { workspacePath: LOCAL, taskId: "sess_archived" };
    assert.equal(await repo.isLiveCrossSessionTask(archived), false);
    assert.ok(await repo.getTaskMeta(archived), "ordinary metadata retains archived tasks");
    assert.equal(await repo.getTaskMeta({ ...archived, forCrossSessionInbox: true }), null);
    await repo.syncTaskMeta({ meta: task("sess_local") });
    assert.equal((await repo.getTaskMeta({ workspacePath: LOCAL, taskId: "sess_local", forCrossSessionInbox: true }))?.taskId, "sess_local");
  });
});

test("encrypted storage seals held message payloads with the exact workspace, task, and message id", async () => {
  await withRepo(async (repo, path) => {
    await seedPair(repo);
    const database = new DatabaseSync(path);
    const key = generateStorageKey();
    registerHostStorageKey(key);
    try {
      writeTaskStorageGuard(database, { mode: "encrypted", titles: "encrypted", keyId: key.keyId });
      database.close();
      const result = await repo.receiveCrossSessionMessage({
        workspacePath: LOCAL,
        taskId: "sess_receiver",
        fromTaskId: "sess_sender",
        messageId: "call-secret",
        content: "private-marker-should-not-be-plaintext",
        createdAt: 1_001,
      });
      assert.equal(result.state, "held");
      const check = new DatabaseSync(path);
      try {
        const row = check
          .prepare("SELECT payload FROM task_cross_session_messages WHERE task_id = 'sess_receiver' AND message_id = 'call-secret'")
          .get() as { payload: Uint8Array };
        const stored = Buffer.from(row.payload).toString("utf8");
        assert.match(stored, /^orvenc2:/);
        assert.equal(stored.includes("private-marker-should-not-be-plaintext"), false);
      } finally {
        check.close();
      }
      assert.equal(
        (await repo.listPendingCrossSessionMessages({ workspacePath: LOCAL, taskId: "sess_receiver" }))[0]?.content,
        "private-marker-should-not-be-plaintext",
      );
    } finally {
      if (database.isOpen) database.close();
      forgetHostStorageKey(key.keyId);
    }
  });
});

test("a routed delivery holds once at the target and returns its correlated receipt to the source", async () => {
  const { createOrvletTaskServiceAdapter } = await import("../src/orvlet-agent/orvletTaskServiceAdapter.js");
  await withRepo(async repo => {
    await seedPair(repo);
    const events: unknown[] = [];
    const createHost = (forward?: Parameters<typeof createOrvletTaskServiceAdapter>[0]["forwardSessionMessageSendRequested"]) => createOrvletTaskServiceAdapter({
      forwardSessionMessageSendRequested: forward,
      orvletAgentService: { disposeAll() {} } as never,
      taskIndexRepo: repo,
      taskIndexSyncer: new Proxy({}, { get: (_, name) => name === "getWorkspaceEmitter"
        ? () => ({ fire: (event: unknown) => events.push(event) })
        : () => ({ dispose() {} }) }) as never,
    });
    const target = createHost();
    const source = createHost(async request => {
      const receipt = await target.deliverSessionMessage(request);
      assert.equal(receipt.requestId, request.requestId);
      await source.sendSessionMessageDeliveryResult({ ...receipt, messageId: "other-message", status: "failed", outcome: "refused" });
      await source.sendSessionMessageDeliveryResult(receipt);
    });
    const from = { workspacePath: LOCAL, taskId: "sess_sender" };
    const to = { workspacePath: LOCAL, taskId: "sess_receiver" };
    await source.getTaskMeta(from);
    await target.getTaskMeta(to);
    const input = { workspacePath: LOCAL, fromTaskId: from.taskId, toTaskId: to.taskId, messageId: "message", createdAt: Date.now(), content: "Hello" };
    assert.equal(await source.deliverCrossSessionMessage(input), "held");
    assert.deepEqual(events, [{ type: "workspace_task_inbox_changed", ...to }]);
    assert.equal((await target.listPendingCrossSessionMessages(to)).length, 1);
    await target.resolvePendingCrossSessionMessage({ ...to, messageId: "message", expectedContent: "Hello", expectedFromTaskId: from.taskId, decision: "refuse" });
    assert.deepEqual(events.at(-1), { type: "workspace_task_inbox_changed", ...to });
    assert.equal(await source.deliverCrossSessionMessage(input), "refused");
  });
});

// Wave 3A tests: Local Host SQLite commit batching & contention reduction
// (specs/runtime-and-ui-performance.md §1).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import {
  SqliteWriteBatcher,
  type SqliteBatchDatabase,
} from "../src/session/tasksDatabase/writeBatcher.js";

function makeTaskMeta(overrides: Partial<OrvletTaskMeta> & { taskId: string }): OrvletTaskMeta {
  const now = Date.now();
  return {
    taskId: overrides.taskId,
    traceId: overrides.traceId ?? `trace_${overrides.taskId}`,
    workspacePath: overrides.workspacePath ?? "/tmp/wave3a-ws",
    ...(overrides.workspaceIdentity ? { workspaceIdentity: overrides.workspaceIdentity } : {}),
    title: overrides.title ?? `Task ${overrides.taskId}`,
    status: overrides.status ?? "running",
    provider: "orvlet",
    mode: "auto",
    model: "claude-sonnet-4",
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
    ...(overrides.pendingInteraction ? { pendingInteraction: overrides.pendingInteraction } : {}),
    ...(overrides.lastError !== undefined ? { lastError: overrides.lastError } : {}),
  };
}

async function withTempRepo(
  options: { maxDelayMs?: number; maxBatchSize?: number },
  fn: (ctx: { repo: TaskIndexRepo; dbPath: string; dir: string }) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-wave3a-sqlite-"));
  const dbPath = join(dir, "tasks-index.sqlite");
  const repo = new TaskIndexRepo(dbPath, 5000, options);
  try {
    await fn({ repo, dbPath, dir });
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("burst writes coalesce into one atomic SQLite transaction while preserving FIFO causal order", async () => {
  await withTempRepo({ maxDelayMs: 40, maxBatchSize: 32 }, async ({ repo }) => {
    await repo.ensureReady();
    const writes: Array<Promise<OrvletTaskMeta | null>> = [];
    for (let i = 0; i < 20; i += 1) {
      writes.push(
        repo.syncTaskMeta({
          meta: makeTaskMeta({
            taskId: `sess_burst_${i}`,
            title: `Burst task ${i}`,
            status: "running",
            updatedAt: 1000 + i,
          }),
        }),
      );
    }
    // Causal follow-up patches on the same task within the same burst.
    writes.push(
      repo.applyAgentPatch({
        workspacePath: "/tmp/wave3a-ws",
        taskId: "sess_burst_0",
        patch: { title: "Step 1", updatedAt: 2001 },
      }),
    );
    writes.push(
      repo.applyAgentPatch({
        workspacePath: "/tmp/wave3a-ws",
        taskId: "sess_burst_0",
        patch: { title: "Step 2 (final)", updatedAt: 2002 },
      }),
    );

    const results = await Promise.all(writes);
    assert.equal(results.length, 22);

    const stats = repo.getWriteBatcherStats();
    assert.equal(stats.totalOperations, 22);
    assert.equal(stats.totalTransactions, 1, "22 burst writes must commit in 1 atomic transaction");
    assert.equal(stats.totalCoalescedBatches, 1);

    const updated = await repo.getTaskMeta({
      workspacePath: "/tmp/wave3a-ws",
      taskId: "sess_burst_0",
    });
    assert.equal(updated?.title, "Step 2 (final)");
    assert.equal(updated?.updatedAt, 2002);
  });
});

test("maxBatchSize triggers immediate atomic flush without waiting for maxDelayMs", async () => {
  await withTempRepo({ maxDelayMs: 5_000, maxBatchSize: 32 }, async ({ repo }) => {
    await repo.ensureReady();
    const started = Date.now();
    const promises = Array.from({ length: 64 }, (_, i) =>
      repo.seedTaskMetaIfMissing(
        makeTaskMeta({ taskId: `sess_seed_${i}`, status: "running", updatedAt: 3000 + i }),
      ),
    );
    await Promise.all(promises);
    const elapsedMs = Date.now() - started;

    assert.ok(elapsedMs < 1_000, `expected immediate flush at batch cap, took ${elapsedMs}ms`);
    const stats = repo.getWriteBatcherStats();
    assert.equal(stats.totalOperations, 64);
    assert.equal(stats.totalTransactions, 2, "64 writes with maxBatchSize=32 commit in 2 transactions");
  });
});

test("turn boundary, approval prompt, and error transitions flush immediately", async () => {
  await withTempRepo({ maxDelayMs: 5_000, maxBatchSize: 32 }, async ({ repo }) => {
    await repo.ensureReady();
    const t0 = Date.now();

    // Terminal completed status flushes immediately.
    await repo.syncTaskMeta({
      meta: makeTaskMeta({ taskId: "sess_term", status: "completed", updatedAt: 100 }),
    });
    // Pending interaction (approval/question) flushes immediately.
    await repo.syncTaskMeta({
      meta: makeTaskMeta({
        taskId: "sess_approval",
        status: "running",
        updatedAt: 101,
        pendingInteraction: {
          kind: "permission",
          requestId: "req_1",
          toolName: "Bash",
          createdAt: 101,
        },
      }),
    });
    // Error patch flushes immediately.
    await repo.applyAgentPatch({
      workspacePath: "/tmp/wave3a-ws",
      taskId: "sess_approval",
      patch: {
        status: "error",
        lastError: { message: "Command failed", timestamp: 102 },
        updatedAt: 102,
      },
    });

    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 1_000, `critical boundaries must not wait for 5s batch window (${elapsedMs}ms)`);
    const stats = repo.getWriteBatcherStats();
    assert.equal(stats.totalImmediateFlushes, 3);
    assert.equal(stats.pendingCount, 0);
  });
});

test("read-after-write barrier flushes pending queued writes before serving reads", async () => {
  await withTempRepo({ maxDelayMs: 5_000, maxBatchSize: 32 }, async ({ repo }) => {
    await repo.ensureReady();
    const t0 = Date.now();
    // Enqueue a non-terminal write without awaiting its 5s timer first.
    const writePromise = repo.syncTaskMeta({
      meta: makeTaskMeta({
        taskId: "sess_raw",
        title: "Fresh before read",
        status: "running",
        updatedAt: 5000,
      }),
    });
    // Immediately read; read barrier must flush queued write before SELECT.
    const meta = await repo.getTaskMeta({
      workspacePath: "/tmp/wave3a-ws",
      taskId: "sess_raw",
    });
    await writePromise;

    assert.equal(meta?.title, "Fresh before read");
    assert.ok(Date.now() - t0 < 1_000, "read-after-write barrier must flush without waiting 5s");
  });
});

test("close() synchronously drains queued writes to disk for crash/shutdown durability", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-wave3a-close-"));
  const dbPath = join(dir, "tasks-index.sqlite");
  try {
    const repo = new TaskIndexRepo(dbPath, 5000, { maxDelayMs: 5_000, maxBatchSize: 32 });
    await repo.ensureReady();
    const pendingWrite = repo.syncTaskMeta({
      meta: makeTaskMeta({
        taskId: "sess_shutdown",
        title: "Persisted across shutdown",
        status: "running",
        updatedAt: 9000,
      }),
    });
    // Allow ensureReady microtask inside syncTaskMeta to push onto batcher before close().
    await new Promise((resolve) => setImmediate(resolve));
    repo.close();
    await pendingWrite;

    const reopened = new TaskIndexRepo(dbPath, 5000);
    try {
      const persisted = await reopened.getTaskMeta({
        workspacePath: "/tmp/wave3a-ws",
        taskId: "sess_shutdown",
      });
      assert.equal(persisted?.title, "Persisted across shutdown");
    } finally {
      reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SqliteWriteBatcher retries transient SQLITE_BUSY and isolates domain errors per operation", async () => {
  let busyRemaining = 2;
  let inTx = false;
  const committedValues: string[] = [];
  let stagedValues: string[] = [];
  const fakeDb: SqliteBatchDatabase = {
    get isTransaction() {
      return inTx;
    },
    exec(sql: string) {
      if (sql === "BEGIN IMMEDIATE") {
        if (busyRemaining > 0) {
          busyRemaining -= 1;
          const err = Object.assign(new Error("database is locked"), { errcode: 5 });
          throw err;
        }
        inTx = true;
        stagedValues = [];
      } else if (sql === "COMMIT") {
        committedValues.push(...stagedValues);
        stagedValues = [];
        inTx = false;
      } else if (sql === "ROLLBACK") {
        stagedValues = [];
        inTx = false;
      }
    },
  };

  const batcher = new SqliteWriteBatcher(() => fakeDb, {
    maxDelayMs: 20,
    maxBatchSize: 8,
    retryBackoffMs: [1, 2, 4],
  });

  // First batch: succeeds after 2 transient SQLITE_BUSY retries.
  const [a, b] = await Promise.all([
    batcher.enqueue(() => {
      stagedValues.push("a");
      return "ok-a";
    }),
    batcher.enqueue(() => {
      stagedValues.push("b");
      return "ok-b";
    }),
  ]);
  assert.equal(a, "ok-a");
  assert.equal(b, "ok-b");
  assert.deepEqual(committedValues, ["a", "b"]);
  assert.equal(batcher.getStats().totalBusyRetries, 2);

  // Second batch: middle op throws a domain error; sibling ops must still commit cleanly in FIFO order.
  const settled = await Promise.allSettled([
    batcher.enqueue(() => {
      stagedValues.push("c");
      return "ok-c";
    }),
    batcher.enqueue(() => {
      stagedValues.push("bad");
      throw new Error("constraint violation");
    }),
    batcher.enqueue(() => {
      stagedValues.push("d");
      return "ok-d";
    }),
  ]);

  assert.equal(settled[0]!.status, "fulfilled");
  assert.equal(settled[1]!.status, "rejected");
  assert.equal(settled[2]!.status, "fulfilled");
  assert.deepEqual(committedValues, ["a", "b", "c", "d"]);
  assert.equal(batcher.getStats().totalIsolatedReplays, 1);
});

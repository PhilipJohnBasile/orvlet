// Bounded sampling for the cross-session embedding path (specs/session-search-vector-rag.md).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  forgetHostStorageKey,
  openSessionEmbeddingValue,
  registerHostStorageKey,
  sealSessionEmbeddingValue,
  writeTaskStorageGuard,
} from "../src/encryptedStorage/taskIndexCipher.js";
import { generateStorageKey } from "@orvlet/shared/storage-encryption";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { createSessionSearchHandler } from "../src/session/sessionSearch.js";
import { TASK_INDEX_SCHEMA } from "../src/session/tasksDatabase/schema-v1.js";
import { TASK_SESSION_VECTORS_MIGRATION_SQL } from "../src/session/tasksDatabase/task-session-vectors-v15.js";
import {
  buildSessionEmbeddingText,
  SESSION_EMBEDDING_TEXT_MAX_CHARS,
} from "../src/session/sessionEmbeddingText.js";
import {
  buildSessionEmbeddingSource,
  cosineSimilarity,
  decodeSessionEmbedding,
  encodeSessionEmbedding,
  hashSessionEmbeddingSource,
  reciprocalRankFusionScore,
  SESSION_SEARCH_VECTOR_SCAN_PAGE_SIZE,
} from "../src/session/sessionEmbeddingVectors.js";

test("session embedding text keeps the title and representative early, middle and late excerpts", () => {
  const body = Array.from({ length: 40 }, (_, index) => `segment-${index} ${"x".repeat(500)}`).join(
    "\n",
  );
  const embedded = buildSessionEmbeddingText("  Retrieval design  ", body);

  assert.ok(embedded.length <= SESSION_EMBEDDING_TEXT_MAX_CHARS);
  assert.ok(embedded.startsWith("Task: Retrieval design"));
  assert.match(embedded, /segment-0 /);
  assert.match(embedded, /segment-13 /);
  assert.match(embedded, /segment-26 /);
  assert.match(embedded, /segment-37 /);
  assert.match(embedded, /segment-39 /);
});

test("session embedding text handles empty bodies and limits oversized titles", () => {
  assert.equal(buildSessionEmbeddingText(" Title ", "  "), "Title");

  const embedded = buildSessionEmbeddingText("t".repeat(20_000), "body");
  assert.ok(embedded.length <= SESSION_EMBEDDING_TEXT_MAX_CHARS);
  assert.ok(embedded.endsWith("body"));
});

test("session vectors round-trip as float32, reject malformed values and fuse both ranks", () => {
  const sourceDigest = hashSessionEmbeddingSource("Task: prior decision\n\nuse bounded retries");
  const payload = encodeSessionEmbedding([1, 0, -0.25], sourceDigest);
  assert.ok(payload);
  const decoded = decodeSessionEmbedding(payload);
  assert.equal(decoded?.sourceDigest, sourceDigest);
  assert.deepEqual(decoded?.vector, [1, 0, -0.25]);
  assert.equal(encodeSessionEmbedding([Number.NaN], sourceDigest), null);
  assert.equal(decodeSessionEmbedding("not-json"), null);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 0], [1]), null);
  assert.equal(reciprocalRankFusionScore(1, 1), 2 / 61);
  assert.equal(reciprocalRankFusionScore(), 0);
});

test("vector migration scopes rows to tasks and clears derived vectors on source or storage changes", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("PRAGMA foreign_keys = ON");
    database.exec(TASK_INDEX_SCHEMA);
    database.exec("ALTER TABLE tasks ADD COLUMN searchable_text TEXT NOT NULL DEFAULT ''");
    database.exec("ALTER TABLE tasks ADD COLUMN sealed_text TEXT");
    database.exec(`CREATE TABLE task_storage_setting (
      key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL
    )`);
    database.exec(TASK_SESSION_VECTORS_MIGRATION_SQL);
    database
      .prepare(`INSERT INTO tasks (
      workspace_key, workspace_path, task_id, provider, created_at, updated_at, searchable_text
    ) VALUES ('/a', '/a', 'sess_1', 'orvlet', 1, 1, 'alpha')`)
      .run();

    const addVector = () =>
      database
        .prepare(`INSERT INTO task_session_embeddings
      (workspace_key, task_id, encoder_identity, payload, updated_at)
      VALUES ('/a', 'sess_1', 'local-model', ?, 1)`)
        .run(Buffer.from("vector"));
    const count = () =>
      (database.prepare("SELECT count(*) AS n FROM task_session_embeddings").get() as { n: number })
        .n;

    addVector();
    database
      .prepare("UPDATE tasks SET updated_at = 2 WHERE workspace_key = '/a' AND task_id = 'sess_1'")
      .run();
    assert.equal(count(), 1, "metadata-only updates keep a valid source vector");
    database
      .prepare(
        "UPDATE tasks SET searchable_text = 'beta' WHERE workspace_key = '/a' AND task_id = 'sess_1'",
      )
      .run();
    assert.equal(count(), 0, "transcript updates invalidate the vector");

    addVector();
    database
      .prepare(
        "INSERT INTO task_storage_setting (key, value, updated_at) VALUES ('mode', 'plaintext', 1)",
      )
      .run();
    database
      .prepare("UPDATE task_storage_setting SET value = 'encrypted' WHERE key = 'mode'")
      .run();
    assert.equal(count(), 0, "encrypted-storage posture changes discard derived plaintext vectors");

    addVector();
    database.prepare("DELETE FROM tasks WHERE workspace_key = '/a' AND task_id = 'sess_1'").run();
    assert.equal(count(), 0, "deleting a source task cascades its vector");
  } finally {
    database.close();
  }
});

test("encrypted session vectors are bound to their workspace, task and encoder", () => {
  const database = new DatabaseSync(":memory:");
  const key = generateStorageKey();
  try {
    database.exec(`CREATE TABLE task_storage_setting (
      key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL
    )`);
    registerHostStorageKey(key);
    writeTaskStorageGuard(database, { mode: "encrypted", titles: "encrypted", keyId: key.keyId });
    const sealed = sealSessionEmbeddingValue(
      database,
      "/work/project",
      "sess_a",
      "encoder-a",
      "vector-payload",
    );
    assert.match(sealed, /^orvenc2:/);
    assert.equal(
      openSessionEmbeddingValue("/work/project", "sess_a", "encoder-a", sealed),
      "vector-payload",
    );
    assert.throws(() => openSessionEmbeddingValue("/work/other", "sess_a", "encoder-a", sealed));
    assert.throws(() => openSessionEmbeddingValue("/work/project", "sess_b", "encoder-a", sealed));
    assert.throws(() => openSessionEmbeddingValue("/work/project", "sess_a", "encoder-b", sealed));
  } finally {
    forgetHostStorageKey(key.keyId);
    database.close();
  }
});

test("SearchSessions retrieves differently worded sessions, reuses vectors and invalidates changed text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-session-vectors-"));
  const databasePath = join(dir, "tasks-index.sqlite");
  const repo = new TaskIndexRepo(databasePath);
  const embedRequests: string[][] = [];
  const embedTexts = async ({ texts }: { texts: readonly string[] }) => {
    embedRequests.push([...texts]);
    return {
      ok: true as const,
      identity: "fixture-local-encoder",
      vectors: texts.map((text) =>
        /temporary outage|exponential backoff/iu.test(text) ? [1, 0] : [0, 1],
      ),
    };
  };
  const writeSession = (taskId: string, title: string, searchableText: string, updatedAt: number) =>
    repo.syncTaskMeta({
      meta: {
        taskId,
        traceId: `trace-${taskId}`,
        title,
        workspacePath: "/semantic/project",
        createdAt: 1_000,
        updatedAt,
        mode: "build",
        provider: "orvlet",
      } as never,
      searchableText,
    });
  const search = createSessionSearchHandler(() => repo, embedTexts);

  try {
    await writeSession(
      "sess_recovery",
      "Gateway recovery",
      "Use exponential backoff when an endpoint is unavailable.",
      2_000,
    );
    const query = "What should callers do during a temporary outage?";
    const first = await search({
      workspace: { workspacePath: "/semantic/project", workspaceKey: "/semantic/project" },
      query,
      limit: 5,
      excludeSessionId: "sess_current",
    });
    assert.equal(first.ok, true);
    if (!first.ok) throw new Error(first.errorMessage);
    assert.equal(first.match, "semantic");
    assert.deepEqual(
      first.results.map((item) => item.sessionId),
      ["sess_recovery"],
    );
    assert.equal(first.results[0]?.snippets.length, 1);
    assert.deepEqual(
      embedRequests.map((request) => request.length),
      [1, 1],
    );

    const second = await search({
      workspace: { workspacePath: "/semantic/project", workspaceKey: "/semantic/project" },
      query,
      limit: 5,
      excludeSessionId: "sess_current",
    });
    assert.equal(second.ok, true);
    if (!second.ok) throw new Error(second.errorMessage);
    assert.equal(second.match, "semantic");
    assert.deepEqual(
      embedRequests.map((request) => request.length),
      [1, 1, 1],
      "the cached session is not encoded again",
    );

    await writeSession(
      "sess_recovery",
      "Quota handling",
      "Wait for the provider's retry-after value.",
      3_000,
    );
    const afterEdit = await search({
      workspace: { workspacePath: "/semantic/project", workspaceKey: "/semantic/project" },
      query,
      limit: 5,
      excludeSessionId: "sess_current",
    });
    assert.equal(afterEdit.ok, true);
    if (!afterEdit.ok) throw new Error(afterEdit.errorMessage);
    assert.equal(afterEdit.match, "none", "a stale vector cannot recall the prior transcript");
    assert.deepEqual(
      embedRequests.map((request) => request.length),
      [1, 1, 1, 1, 1],
    );
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("session vector backfill uses at most 31 corpus texts per search", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-session-vector-backfill-"));
  const databasePath = join(dir, "tasks-index.sqlite");
  const repo = new TaskIndexRepo(databasePath);
  const batches: number[] = [];
  const embedTexts = async ({ texts }: { texts: readonly string[] }) => {
    batches.push(texts.length);
    return {
      ok: true as const,
      identity: "fixture-local-encoder",
      vectors: texts.map(() => [1, 0]),
    };
  };
  try {
    for (let index = 0; index < 35; index += 1) {
      await repo.syncTaskMeta({
        meta: {
          taskId: `sess_${index}`,
          traceId: `trace-${index}`,
          title: `Session ${index}`,
          workspacePath: "/semantic/backfill",
          createdAt: index + 1,
          updatedAt: index + 1,
          mode: "build",
          provider: "orvlet",
        } as never,
        searchableText: `Distinct session transcript ${index}`,
      });
    }
    await repo.searchSessions({
      workspaceKey: "/semantic/backfill",
      query: "no keyword hit",
      limit: 5,
      embedTexts,
    });
    await repo.searchSessions({
      workspaceKey: "/semantic/backfill",
      query: "no keyword hit",
      limit: 5,
      embedTexts,
    });
    assert.deepEqual(batches, [1, 31, 1, 4]);
    const database = new DatabaseSync(databasePath);
    try {
      const count = database.prepare("SELECT count(*) AS n FROM task_session_embeddings").get() as {
        n: number;
      };
      assert.equal(count.n, 35);
    } finally {
      database.close();
    }
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("semantic scan pages the full exact workspace and encoder corpus", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-session-vector-pages-"));
  const databasePath = join(dir, "tasks-index.sqlite");
  const workspacePath = "/semantic/paged";
  const remoteIdentity = "remote:ssh:builder:/semantic/paged";
  const encoderIdentity = "fixture-local-encoder";
  const repo = new TaskIndexRepo(databasePath);
  const sessions = Array.from({ length: SESSION_SEARCH_VECTOR_SCAN_PAGE_SIZE + 7 }, (_, index) => ({
    taskId: index === 0 ? "sess_older_semantic_match" : `sess_page_${index}`,
    title: index === 0 ? "Deep outage recovery" : `Routine log ${index}`,
    searchableText: `Routine record ${index} with unrelated details.`,
    updatedAt: 10_000 + index,
    vector: index === 0 ? [1, 0] : [0, 1],
  }));
  const remote = {
    taskId: "sess_remote_same_path",
    title: "Remote outage recovery",
    searchableText: "A remote session should remain isolated.",
    updatedAt: 1_000_000,
  };
  const lexical = {
    taskId: "sess_lexical_rank",
    title: "Incident recovery plan",
    searchableText: "Action plan for incident recovery.",
    updatedAt: 2_000_000,
  };
  const otherEncoder = {
    taskId: "sess_other_encoder",
    title: "Poisoned semantic match",
    searchableText: "Appears only under a different encoder.",
    updatedAt: 1_000_001,
  };
  const syncMeta = (
    session: { taskId: string; title: string; searchableText: string; updatedAt: number },
    workspaceIdentity?: string,
  ) =>
    repo.syncTaskMeta({
      meta: {
        taskId: session.taskId,
        traceId: `trace-${session.taskId}`,
        title: session.title,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        createdAt: 1_000,
        updatedAt: session.updatedAt,
        mode: "build",
        provider: "orvlet",
      } as never,
      searchableText: session.searchableText,
    });

  try {
    for (const session of sessions) await syncMeta(session);
    await syncMeta(lexical);
    await syncMeta(remote, remoteIdentity);
    await syncMeta(otherEncoder);
    const database = new DatabaseSync(databasePath);
    try {
      const insert = database.prepare(`
        INSERT INTO task_session_embeddings
          (workspace_key, task_id, encoder_identity, payload, updated_at)
        VALUES (?, ?, ?, ?, ?)
      `);
      const addVector = (
        workspaceKey: string,
        session: { taskId: string; title: string; searchableText: string; updatedAt: number },
        identity: string,
        vector: number[],
      ) => {
        const source = buildSessionEmbeddingSource(session.title, session.searchableText);
        const payload = encodeSessionEmbedding(vector, source.sourceDigest);
        assert.ok(payload);
        const sealed = sealSessionEmbeddingValue(
          database,
          workspaceKey,
          session.taskId,
          identity,
          payload,
        );
        insert.run(
          workspaceKey,
          session.taskId,
          identity,
          Buffer.from(sealed, "utf8"),
          session.updatedAt,
        );
      };
      for (const session of sessions)
        addVector(workspacePath, session, encoderIdentity, session.vector);
      addVector(workspacePath, lexical, encoderIdentity, [0.5, Math.sqrt(0.75)]);
      addVector(remoteIdentity, remote, encoderIdentity, [1, 0]);
      addVector(workspacePath, otherEncoder, "different-encoder", [1, 0]);
    } finally {
      database.close();
    }

    const requests: string[][] = [];
    const query = "incident recovery";
    const result = await repo.searchSessions({
      workspaceKey: workspacePath,
      query,
      limit: 2,
      embedTexts: async ({ texts }) => {
        requests.push([...texts]);
        if (texts[0] !== query)
          return {
            ok: false,
            reason: "failed",
            errorMessage: "Fixture refuses candidate encoding.",
          };
        return {
          ok: true,
          identity: encoderIdentity,
          vectors: texts.map(() => [1, 0]),
        };
      },
    });
    assert.equal(result.match, "hybrid");
    assert.equal(result.total, 2);
    assert.deepEqual(
      result.items.map((item) => item.taskId),
      ["sess_lexical_rank", "sess_older_semantic_match"],
      "paged semantic ranks preserve hybrid order and include the best older semantic-only row",
    );
    assert.deepEqual(requests, [
      [query],
      ["Task: Poisoned semantic match\n\nAppears only under a different encoder."],
    ]);
    const databaseCheck = new DatabaseSync(databasePath);
    try {
      const currentEncoderVector = databaseCheck
        .prepare(
          "SELECT 1 FROM task_session_embeddings WHERE workspace_key = ? AND task_id = ? AND encoder_identity = ?",
        )
        .get(workspacePath, otherEncoder.taskId, encoderIdentity);
      assert.equal(currentEncoderVector, undefined);
    } finally {
      databaseCheck.close();
    }
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an aborted read-only vector snapshot falls back, releases WAL state and recovers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-session-vector-abort-"));
  const databasePath = join(dir, "tasks-index.sqlite");
  const repo = new TaskIndexRepo(databasePath);
  const query = "recovery plan";
  const originalTimeout = AbortSignal.timeout;
  try {
    await repo.syncTaskMeta({
      meta: {
        taskId: "sess_abort",
        traceId: "trace-abort",
        title: "Recovery plan",
        workspacePath: "/abort/project",
        createdAt: 1,
        updatedAt: 2,
        mode: "build",
        provider: "orvlet",
      } as never,
      searchableText: "We chose a recovery plan after the outage.",
    });

    AbortSignal.timeout = (() =>
      AbortSignal.abort(new Error("fixture abort"))) as typeof AbortSignal.timeout;
    const aborted = await repo.searchSessions({
      workspaceKey: "/abort/project",
      query,
      limit: 5,
      embedTexts: async ({ texts }) => ({
        ok: true,
        identity: "fixture-local-encoder",
        vectors: texts.map(() => [1, 0]),
      }),
    });
    assert.equal(aborted.match, "fulltext", "an aborted semantic scan returns the keyword result");
    assert.deepEqual(
      aborted.items.map((item) => item.taskId),
      ["sess_abort"],
    );

    const checkpointDatabase = new DatabaseSync(databasePath);
    try {
      const checkpoint = checkpointDatabase.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as {
        busy: number;
      };
      assert.equal(checkpoint.busy, 0, "the timed-out read-only snapshot released its WAL reader");
    } finally {
      checkpointDatabase.close();
    }

    AbortSignal.timeout = originalTimeout;
    const recovered = await repo.searchSessions({
      workspaceKey: "/abort/project",
      query,
      limit: 5,
      embedTexts: async ({ texts }) => ({
        ok: true,
        identity: "fixture-local-encoder",
        vectors: texts.map(() => [1, 0]),
      }),
    });
    assert.equal(recovered.match, "hybrid", "the next search can use the cached vector");
    assert.deepEqual(
      recovered.items.map((item) => item.taskId),
      ["sess_abort"],
    );
  } finally {
    AbortSignal.timeout = originalTimeout;
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("migrated vector pages use workspace-order indexes without a temporary sort", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-session-vector-query-plan-"));
  const databasePath = join(dir, "tasks-index.sqlite");
  const workspaceKey = "/semantic/query-plan";
  const encoderIdentity = "fixture-local-encoder";
  const repo = new TaskIndexRepo(databasePath);
  try {
    await repo.syncTaskMeta({
      meta: {
        taskId: "sess_query_plan",
        traceId: "trace-query-plan",
        title: "Query plan fixture",
        workspacePath: workspaceKey,
        createdAt: 1,
        updatedAt: 2,
        mode: "build",
        provider: "orvlet",
      } as never,
      searchableText: "fixture transcript",
    });

    const database = new DatabaseSync(databasePath);
    try {
      database.exec("PRAGMA foreign_keys = ON");
      database
        .prepare(`INSERT INTO task_session_embeddings
          (workspace_key, task_id, encoder_identity, payload, updated_at)
          VALUES (?, 'sess_query_plan', ?, ?, 2)`)
        .run(workspaceKey, encoderIdentity, Buffer.from("fixture-vector"));

      const fromWhere = `FROM tasks INDEXED BY idx_tasks_session_search_vector_order
        CROSS JOIN task_session_embeddings AS cached INDEXED BY idx_task_session_embeddings_encoder
        WHERE tasks.deleted = 0
          AND tasks.workspace_key = ?
          AND tasks.provider = ?
          AND tasks.task_id LIKE 'sess\\_%' ESCAPE '\\'
          AND cached.workspace_key = tasks.workspace_key
          AND cached.task_id = tasks.task_id
          AND cached.encoder_identity = ?`;
      const select = `SELECT tasks.*, cached.encoder_identity, cached.payload AS embedding_payload
        ${fromWhere}
        ORDER BY tasks.updated_at DESC, tasks.created_at DESC, tasks.task_id DESC LIMIT ?`;
      const nextSelect = `SELECT tasks.*, cached.encoder_identity, cached.payload AS embedding_payload
        ${fromWhere}
          AND (tasks.updated_at, tasks.created_at, tasks.task_id) < (?, ?, ?)
        ORDER BY tasks.updated_at DESC, tasks.created_at DESC, tasks.task_id DESC LIMIT ?`;
      const plans = [
        database
          .prepare(`EXPLAIN QUERY PLAN ${select}`)
          .all(workspaceKey, "orvlet", encoderIdentity, SESSION_SEARCH_VECTOR_SCAN_PAGE_SIZE),
        database
          .prepare(`EXPLAIN QUERY PLAN ${nextSelect}`)
          .all(
            workspaceKey,
            "orvlet",
            encoderIdentity,
            2,
            1,
            "sess_query_plan",
            SESSION_SEARCH_VECTOR_SCAN_PAGE_SIZE,
          ),
      ];
      for (const plan of plans) {
        const details = plan.map((row) => (row as { detail: string }).detail).join("\n");
        assert.match(details, /idx_tasks_session_search_vector_order/);
        assert.match(details, /idx_task_session_embeddings_encoder/);
        assert.doesNotMatch(details, /USE TEMP B-TREE FOR ORDER BY/i);
      }
    } finally {
      database.close();
    }
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a remote workspace embedding search never returns a same-path local session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-session-vector-scope-"));
  const repo = new TaskIndexRepo(join(dir, "tasks-index.sqlite"));
  const remoteIdentity = "remote:ssh:builder:/work/project";
  const embedTexts = async ({ texts }: { texts: readonly string[] }) => ({
    ok: true as const,
    identity: "fixture-local-encoder",
    vectors: texts.map(() => [1, 0]),
  });
  try {
    for (const task of [
      { taskId: "sess_local", workspacePath: "/work/project", title: "Local notes" },
      {
        taskId: "sess_remote",
        workspacePath: "/work/project",
        workspaceIdentity: remoteIdentity,
        title: "Remote notes",
      },
    ]) {
      await repo.syncTaskMeta({
        meta: {
          ...task,
          traceId: `trace-${task.taskId}`,
          createdAt: 1,
          updatedAt: 2,
          mode: "build",
          provider: "orvlet",
        } as never,
        searchableText: `Private session ${task.taskId}`,
      });
    }
    const result = await repo.searchSessions({
      workspaceKey: remoteIdentity,
      query: "semantically related question",
      limit: 5,
      embedTexts,
    });
    assert.deepEqual(
      result.items.map((item) => item.taskId),
      ["sess_remote"],
    );
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a non-local encoder refusal preserves keyword search and stores no vectors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-session-vector-locality-"));
  const databasePath = join(dir, "tasks-index.sqlite");
  const repo = new TaskIndexRepo(databasePath);
  try {
    await repo.syncTaskMeta({
      meta: {
        taskId: "sess_keyword",
        traceId: "trace-keyword",
        title: "Retry policy",
        workspacePath: "/keyword/project",
        createdAt: 1,
        updatedAt: 2,
        mode: "build",
        provider: "orvlet",
      } as never,
      searchableText: "retry after the remote service recovers",
    });
    const result = await repo.searchSessions({
      workspaceKey: "/keyword/project",
      query: "retry",
      limit: 5,
      embedTexts: async () => ({
        ok: false,
        reason: "notLocal",
        errorMessage: "The selected encoder is remote.",
      }),
    });
    assert.equal(result.match, "fulltext");
    assert.deepEqual(
      result.items.map((item) => item.taskId),
      ["sess_keyword"],
    );
    const database = new DatabaseSync(databasePath);
    try {
      const count = database.prepare("SELECT count(*) AS n FROM task_session_embeddings").get() as {
        n: number;
      };
      assert.equal(count.n, 0);
    } finally {
      database.close();
    }
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

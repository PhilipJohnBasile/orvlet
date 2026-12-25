// Session search over the task index (specs/session-search.md): FTS5 migration with backfill,
// trigger sync, workspace-key isolation, ranking, query safety, substring fallback and snippets.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { createSessionSearchHandler } from "../src/session/sessionSearch.js";
import {
  buildTaskSearchMatchExpression,
  extractTaskSearchWords,
} from "../src/session/taskSearchQuery.js";
import { TASK_INDEX_SCHEMA } from "../src/session/tasksDatabase/schema-v1.js";

const LOCAL = "/work/project";
const REMOTE_IDENTITY = "remote:ssh:build-host:/work/project";

function meta(taskId: string, extra: Record<string, unknown> = {}) {
  return {
    taskId,
    traceId: `trace-${taskId}`,
    title: taskId,
    workspacePath: LOCAL,
    createdAt: 1_000,
    updatedAt: 2_000,
    mode: "build" as const,
    provider: "orvlet" as const,
    ...extra,
  };
}

async function withRepo(run: (context: { path: string; repo: TaskIndexRepo }) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-session-search-"));
  const path = join(dir, "tasks-index.sqlite");
  const repo = new TaskIndexRepo(path);
  try {
    await run({ path, repo });
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("query words become quoted prefix terms and FTS5 syntax is inert", () => {
  assert.deepEqual(extractTaskSearchWords("Auth  bug, auth BUG!"), ["Auth", "bug"]);
  assert.equal(buildTaskSearchMatchExpression('title:"x" OR NEAR(a b)*'), '"title"* "x"* "OR"* "NEAR"* "a"* "b"*');
  assert.equal(buildTaskSearchMatchExpression("¿¡!!"), null);
  assert.equal(buildTaskSearchMatchExpression("naïve café"), '"naïve"* "café"*');
});

test("migration backfills rows that existed before it and keeps them unchanged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-session-search-legacy-"));
  const path = join(dir, "tasks-index.sqlite");
  try {
    // A database in the state of the previous build: schema and ledger up to 0005, one task row.
    const legacyRepo = new TaskIndexRepo(path);
    await legacyRepo.syncTaskMeta({
      meta: meta("sess_old", { title: "Database migration plan" }),
      searchableText: "We decided to shard the orders table by tenant.",
    });
    legacyRepo.close();
    const database = new DatabaseSync(path);
    database.exec("DROP TRIGGER tasks_search_fts_after_insert");
    database.exec("DROP TRIGGER tasks_search_fts_after_delete");
    database.exec("DROP TRIGGER tasks_search_fts_after_update");
    database.exec("DROP TABLE tasks_search_fts");
    database.exec("DELETE FROM tasks_schema_migration WHERE id = '0006_task_search_fts'");
    database.close();

    const repo = new TaskIndexRepo(path);
    try {
      const result = await repo.searchSessions({ workspaceKey: LOCAL, query: "shard tenant", limit: 5 });
      assert.equal(result.match, "fulltext");
      assert.deepEqual(result.items.map((item) => item.taskId), ["sess_old"]);
      const [row] = new DatabaseSync(path)
        .prepare("SELECT title, searchable_text FROM tasks WHERE task_id = 'sess_old'")
        .all() as Array<{ title: string; searchable_text: string }>;
      assert.equal(row?.title, "Database migration plan");
      assert.equal(row?.searchable_text, "We decided to shard the orders table by tenant.");
    } finally {
      repo.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the index follows inserts, text updates and deletes", async () => {
  await withRepo(async ({ path, repo }) => {
    await repo.syncTaskMeta({ meta: meta("sess_a"), searchableText: "alpha kiwi" });
    assert.equal((await repo.searchSessions({ workspaceKey: LOCAL, query: "kiwi", limit: 5 })).total, 1);

    await repo.syncTaskMeta({ meta: meta("sess_a", { updatedAt: 3_000 }), searchableText: "alpha mango" });
    assert.equal((await repo.searchSessions({ workspaceKey: LOCAL, query: "kiwi", limit: 5 })).match, "none");
    assert.equal((await repo.searchSessions({ workspaceKey: LOCAL, query: "mango", limit: 5 })).total, 1);

    // A metadata-only write keeps the indexed text (searchableText undefined preserves the column).
    await repo.updateTaskState({ workspacePath: LOCAL, taskId: "sess_a", patch: { pinned: true } });
    assert.equal((await repo.searchSessions({ workspaceKey: LOCAL, query: "mango", limit: 5 })).total, 1);

    const database = new DatabaseSync(path);
    database.exec("DELETE FROM tasks WHERE task_id = 'sess_a'");
    const leftovers = database
      .prepare("SELECT COUNT(1) AS n FROM tasks_search_fts WHERE tasks_search_fts MATCH 'mango'")
      .get() as { n: number };
    database.close();
    assert.equal(leftovers.n, 0);
  });
});

test("search is scoped to one workspace key: a remote identity never matches a same-path local task", async () => {
  await withRepo(async ({ repo }) => {
    await repo.syncTaskMeta({ meta: meta("sess_local"), searchableText: "invoice rounding bug" });
    await repo.syncTaskMeta({
      meta: meta("sess_remote", { workspaceIdentity: REMOTE_IDENTITY }),
      searchableText: "invoice rounding bug on the build host",
    });
    const local = await repo.searchSessions({ workspaceKey: LOCAL, query: "invoice", limit: 5 });
    assert.deepEqual(local.items.map((item) => item.taskId), ["sess_local"]);
    const remote = await repo.searchSessions({ workspaceKey: REMOTE_IDENTITY, query: "invoice", limit: 5 });
    assert.deepEqual(remote.items.map((item) => item.taskId), ["sess_remote"]);
  });
});

test("ranking prefers title hits, excludes the asking session, deleted rows and other providers", async () => {
  await withRepo(async ({ repo }) => {
    await repo.syncTaskMeta({
      meta: meta("sess_text", { updatedAt: 9_000 }),
      searchableText: "we talked about caching briefly",
    });
    await repo.syncTaskMeta({
      meta: meta("sess_title", { title: "Caching strategy", updatedAt: 1_500 }),
      searchableText: "layers and invalidation",
    });
    await repo.syncTaskMeta({ meta: meta("sess_self"), searchableText: "caching caching" });
    await repo.syncTaskMeta({ meta: meta("sess_gone", { title: "caching" }), searchableText: "caching", deleted: true });
    await repo.syncTaskMeta({ meta: meta("imported-1", { title: "caching" }), searchableText: "caching" });

    const result = await repo.searchSessions({
      workspaceKey: LOCAL,
      query: "cach",
      limit: 10,
      excludeTaskId: "sess_self",
    });
    assert.equal(result.match, "fulltext");
    assert.deepEqual(result.items.map((item) => item.taskId), ["sess_title", "sess_text"]);
    assert.ok(result.items[1]?.snippets[0]?.includes("caching"));
  });
});

test("a query without full-text hits falls back to the substring match", async () => {
  await withRepo(async ({ repo }) => {
    await repo.syncTaskMeta({ meta: meta("sess_mid"), searchableText: "the authentication flow" });
    const midWord = await repo.searchSessions({ workspaceKey: LOCAL, query: "thentic", limit: 5 });
    assert.equal(midWord.match, "substring");
    assert.deepEqual(midWord.items.map((item) => item.taskId), ["sess_mid"]);
    const punctuation = await repo.searchSessions({ workspaceKey: LOCAL, query: "!!", limit: 5 });
    assert.equal(punctuation.match, "none");
  });
});

test("queryTaskList search (command palette #) uses the same matching and snippets", async () => {
  await withRepo(async ({ repo }) => {
    await repo.syncTaskMeta({
      meta: meta("sess_1", { updatedAt: 5_000 }),
      searchableText: "Deploy notes. The staging deploy failed because the token expired.",
    });
    await repo.syncTaskMeta({ meta: meta("sess_2", { updatedAt: 6_000 }), searchableText: "unrelated" });
    const result = await repo.queryTaskList({
      kind: "active",
      workspaceScopes: [{ workspacePath: LOCAL }],
      sortBy: "updated",
      search: "token staging",
      limit: 10,
    });
    assert.equal(result.total, 1);
    assert.equal(result.items[0]?.taskId, "sess_1");
    assert.ok((result.items[0]?.searchSnippets ?? []).some((snippet) => snippet.includes("token")));
    // Nearby words share one window instead of producing overlapping snippets.
    assert.equal(result.items[0]?.searchSnippets?.length, 1);
  });
});

test("the Host handler maps results and caps snippets", async () => {
  const handler = createSessionSearchHandler(() => ({
    async searchSessions(params) {
      assert.equal(params.workspaceKey, REMOTE_IDENTITY);
      assert.equal(params.excludeTaskId, "sess_me");
      return {
        match: "fulltext",
        total: 1,
        items: [
          {
            taskId: "sess_x",
            title: "T",
            createdAt: 1,
            updatedAt: 2,
            archived: true,
            snippets: ["a", "b", "c", "d", "e"],
          },
        ],
      };
    },
  }));
  const response = await handler({
    workspace: { workspacePath: LOCAL, workspaceIdentity: REMOTE_IDENTITY, workspaceKey: REMOTE_IDENTITY },
    query: "x",
    limit: 5,
    excludeSessionId: "sess_me",
  });
  assert.deepEqual(response, {
    ok: true,
    match: "fulltext",
    total: 1,
    results: [
      { sessionId: "sess_x", title: "T", createdAt: 1, updatedAt: 2, archived: true, snippets: ["a", "b", "c", "d"] },
    ],
  });
});

test("the schema constant still creates the tasks table the FTS index is attached to", () => {
  const database = new DatabaseSync(":memory:");
  database.exec(TASK_INDEX_SCHEMA);
  const columns = database.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
  database.close();
  assert.ok(columns.some((column) => column.name === "title"));
});

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runSqliteSessionMigrations } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/migration-runner.ts";
import { runTasksDatabaseMigrations } from "../packages/services/src/session/tasksDatabase/migrations.ts";

const TASKS_MIGRATION = "0004_retired_identifier_cleanup";
const SESSION_MIGRATION = "0023_retired_identifier_cleanup";
const OLD = "/home/user/.zcode/workspace/default";
const NEW = "/home/user/.orvlet/workspace/default";

/** Create every table at the current schema, then forget the cleanup so the next run applies it to seeded rows. */
function tasksDatabaseBeforeCleanup(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  runTasksDatabaseMigrations(db);
  db.prepare("DELETE FROM tasks_schema_migration WHERE id = ?").run(TASKS_MIGRATION);
  return db;
}

function insertTask(
  db: DatabaseSync,
  row: { key: string; path: string; identity?: string; id: string; provider: string; meta: string },
): void {
  db.prepare(
    `INSERT INTO tasks (workspace_key, workspace_path, workspace_identity, task_id, provider, created_at, updated_at, meta_json)
     VALUES (?, ?, ?, ?, ?, 1, 1, ?)`,
  ).run(row.key, row.path, row.identity ?? null, row.id, row.provider, row.meta);
}

function snapshot(db: DatabaseSync, sql: string): unknown {
  return JSON.parse(JSON.stringify(db.prepare(sql).all()));
}

test("tasks index: the retired agent provider and old conversation workspace are rewritten once", () => {
  const db = tasksDatabaseBeforeCleanup();
  try {
    const meta = (path: string, provider: string) =>
      JSON.stringify({ taskId: "x", workspacePath: path, provider, title: "kept" });
    insertTask(db, { key: OLD, path: OLD, id: "local", provider: "glm", meta: meta(OLD, "glm") });
    // A remote workspace whose path matches is not moved: its key is its identity, not its path.
    insertTask(db, { key: "ssh://host", path: OLD, identity: "ssh://host", id: "remote", provider: "orvlet", meta: meta(OLD, "orvlet") });
    // The new key already exists for this task id, so the old row stays where it is.
    insertTask(db, { key: OLD, path: OLD, id: "dup", provider: "orvlet", meta: "not json" });
    insertTask(db, { key: NEW, path: NEW, id: "dup", provider: "orvlet", meta: meta(NEW, "orvlet") });
    insertTask(db, { key: "/work/project", path: "/work/project", id: "other", provider: "orvlet", meta: meta("/work/project", "orvlet") });
    db.prepare(
      "INSERT INTO task_group_view_node_orders VALUES ('task', ?, 1000, 1, 1)",
    ).run(JSON.stringify([OLD, "local"]));

    runTasksDatabaseMigrations(db);

    const rows = snapshot(db, "SELECT workspace_key, workspace_path, task_id, provider, meta_json FROM tasks ORDER BY task_id, workspace_key");
    assert.deepEqual(rows, [
      { workspace_key: NEW, workspace_path: NEW, task_id: "dup", provider: "orvlet", meta_json: meta(NEW, "orvlet") },
      { workspace_key: OLD, workspace_path: OLD, task_id: "dup", provider: "orvlet", meta_json: "not json" },
      { workspace_key: NEW, workspace_path: NEW, task_id: "local", provider: "orvlet", meta_json: meta(NEW, "orvlet") },
      { workspace_key: "/work/project", workspace_path: "/work/project", task_id: "other", provider: "orvlet", meta_json: meta("/work/project", "orvlet") },
      { workspace_key: "ssh://host", workspace_path: OLD, task_id: "remote", provider: "orvlet", meta_json: meta(OLD, "orvlet") },
    ]);
    assert.deepEqual(snapshot(db, "SELECT node_key FROM task_group_view_node_orders"), [
      { node_key: JSON.stringify([NEW, "local"]) },
    ]);

    const before = snapshot(db, "SELECT * FROM tasks ORDER BY task_id, workspace_key");
    runTasksDatabaseMigrations(db);
    assert.deepEqual(snapshot(db, "SELECT * FROM tasks ORDER BY task_id, workspace_key"), before);
  } finally {
    db.close();
  }
});

function insertOffPeak(
  db: DatabaseSync,
  row: { id: string; key: string; sessionId: string | null; status: string },
): void {
  db.prepare(
    `INSERT INTO off_peak_tasks (off_peak_task_id, prompt, permission_mode, workspace_key, workspace_path,
       session_id, status, queued_at, created_at, updated_at)
     VALUES (?, 'kept prompt', 'default', ?, ?, ?, ?, 1, 1, 1)`,
  ).run(row.id, row.key, row.key, row.sessionId, row.status);
}

test("tasks index: colliding active off-peak rows keep the old row instead of failing the migration", () => {
  const db = tasksDatabaseBeforeCleanup();
  try {
    // Already active under the new key for session s1: the old active row for s1 cannot move there.
    insertOffPeak(db, { id: "a-new", key: NEW, sessionId: "s1", status: "queued" });
    insertOffPeak(db, { id: "b-old", key: OLD, sessionId: "s1", status: "queued" });
    // Another session has no collision and moves.
    insertOffPeak(db, { id: "c-old", key: OLD, sessionId: "s2", status: "running" });
    // Finished rows are not bound by the active-session index and always move.
    insertOffPeak(db, { id: "d-old", key: OLD, sessionId: "s1", status: "completed" });
    // Two different old keys that rewrite to the same new key, active for one session: the first moves.
    const nestedA = "/h/.zcode/workspace/.orvlet/workspace/d";
    const nestedB = "/h/.orvlet/workspace/.zcode/workspace/d";
    const nestedNew = "/h/.orvlet/workspace/.orvlet/workspace/d";
    insertOffPeak(db, { id: "e-old", key: nestedA, sessionId: "s3", status: "queued" });
    insertOffPeak(db, { id: "f-old", key: nestedB, sessionId: "s3", status: "queued" });

    runTasksDatabaseMigrations(db);

    assert.deepEqual(
      snapshot(db, "SELECT off_peak_task_id, workspace_key, workspace_path, prompt FROM off_peak_tasks ORDER BY off_peak_task_id"),
      [
        { off_peak_task_id: "a-new", workspace_key: NEW, workspace_path: NEW, prompt: "kept prompt" },
        { off_peak_task_id: "b-old", workspace_key: OLD, workspace_path: OLD, prompt: "kept prompt" },
        { off_peak_task_id: "c-old", workspace_key: NEW, workspace_path: NEW, prompt: "kept prompt" },
        { off_peak_task_id: "d-old", workspace_key: NEW, workspace_path: NEW, prompt: "kept prompt" },
        { off_peak_task_id: "e-old", workspace_key: nestedNew, workspace_path: nestedNew, prompt: "kept prompt" },
        { off_peak_task_id: "f-old", workspace_key: nestedB, workspace_path: nestedB, prompt: "kept prompt" },
      ],
    );
  } finally {
    db.close();
  }
});

function sessionDatabaseBeforeCleanup(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  runSqliteSessionMigrations(db, ":memory:");
  db.prepare("DELETE FROM schema_migration WHERE id = ?").run(SESSION_MIGRATION);
  return db;
}

function insertSession(db: DatabaseSync, id: string, directory: string, workspaceId: string | null): void {
  const projectId = `proj_${directory.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80)}`;
  db.prepare(
    `INSERT INTO session (id, project_id, workspace_id, slug, directory, path, title, version, time_created, time_updated)
     VALUES (?, ?, ?, ?, ?, ?, 'title', '0.16.9', 1, 1)`,
  ).run(id, projectId, workspaceId, id, directory, directory);
  db.prepare(
    "INSERT INTO input_history (id, project_id, session_id, text, kind, time_created) VALUES (?, ?, ?, 'hi', 'prompt', 1)",
  ).run(`input_${id}`, projectId, id);
}

test("session store: stored tool metadata, agent names and old workspace sessions are rewritten once", () => {
  const db = sessionDatabaseBeforeCleanup();
  try {
    insertSession(db, "sess_local", OLD, null);
    insertSession(db, "sess_remote", OLD, "ws_remote");
    insertSession(db, "sess_other", "/work/project", null);
    db.prepare(
      "INSERT INTO permission (project_id, time_created, time_updated, data) VALUES ('proj_home-user-.zcode-workspace-default', 1, 1, '{}')",
    ).run();
    const insertMessage = db.prepare(
      "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, 1, 1, ?)",
    );
    insertMessage.run("msg_1", "sess_local", JSON.stringify({ role: "assistant", agent: "zcode-agent", error: { data: { zcode: { error: { message: "boom" } }, code: 1 } } }));
    insertMessage.run("msg_2", "sess_other", JSON.stringify({ role: "user", agent: "custom-agent", text: "I said zcode" }));
    const insertPart = db.prepare(
      "INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, 'msg_1', 'sess_local', 1, 1, ?)",
    );
    insertPart.run("part_1", JSON.stringify({ type: "tool", state: { raw: { _meta: { zcode: { toolName: "Agent", agentType: "explore", enabled: true, tags: ["a"] } } } } }));
    insertPart.run("part_2", JSON.stringify({ type: "tool", a: { _meta: { zcode: { color: "red" } } }, b: { _meta: { zcode: { color: "blue" } } } }));
    insertPart.run("part_3", JSON.stringify({ type: "tool", _meta: { orvlet: { color: "green" }, zcode: { color: "red" } } }));
    insertPart.run("part_4", "not json with \"zcode\"");
    // More keys than the former eight passes could rename, a boolean and a number whose digits must survive.
    const many = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`k${index}`, { _meta: { zcode: { index } } }]));
    insertPart.run("part_5", JSON.stringify({ type: "tool", ...many }));
    insertPart.run("part_6", '{"type":"tool","_meta":{"zcode":true},"data":{"zcode":12345678901234567890.125}}');
    db.prepare(
      `INSERT INTO model_usage (id, logical_request_id, session_id, query_source, provider_id, model_id, agent, status, started_at)
       VALUES ('usage_1', 'req', 'sess_local', 'main_turn', 'custom', 'model', 'zcode-agent', 'completed', 1)`,
    ).run();

    runSqliteSessionMigrations(db, ":memory:");

    assert.deepEqual(snapshot(db, "SELECT id, project_id, directory, path FROM session ORDER BY id"), [
      { id: "sess_local", project_id: "proj_home-user-.orvlet-workspace-default", directory: NEW, path: NEW },
      { id: "sess_other", project_id: "proj_work-project", directory: "/work/project", path: "/work/project" },
      { id: "sess_remote", project_id: "proj_home-user-.zcode-workspace-default", directory: OLD, path: OLD },
    ]);
    // History follows its own session; the remote session keeps the old project id, so the project-level
    // permission row stays with it.
    assert.deepEqual(snapshot(db, "SELECT session_id, project_id FROM input_history ORDER BY session_id"), [
      { session_id: "sess_local", project_id: "proj_home-user-.orvlet-workspace-default" },
      { session_id: "sess_other", project_id: "proj_work-project" },
      { session_id: "sess_remote", project_id: "proj_home-user-.zcode-workspace-default" },
    ]);
    assert.deepEqual(snapshot(db, "SELECT project_id FROM permission"), [
      { project_id: "proj_home-user-.zcode-workspace-default" },
    ]);
    const data = (table: string, id: string) =>
      JSON.parse((db.prepare(`SELECT data FROM ${table} WHERE id = ?`).get(id) as { data: string }).data);
    assert.deepEqual(data("message", "msg_1"), { role: "assistant", agent: "orvlet-agent", error: { data: { code: 1, orvlet: { error: { message: "boom" } } } } });
    assert.deepEqual(data("message", "msg_2"), { role: "user", agent: "custom-agent", text: "I said zcode" });
    assert.deepEqual(data("part", "part_1"), { type: "tool", state: { raw: { _meta: { orvlet: { toolName: "Agent", agentType: "explore", enabled: true, tags: ["a"] } } } } });
    assert.deepEqual(data("part", "part_2"), { type: "tool", a: { _meta: { orvlet: { color: "red" } } }, b: { _meta: { orvlet: { color: "blue" } } } });
    assert.deepEqual(data("part", "part_3"), { type: "tool", _meta: { orvlet: { color: "green" }, zcode: { color: "red" } } });
    assert.equal((db.prepare("SELECT data FROM part WHERE id = 'part_4'").get() as { data: string }).data, "not json with \"zcode\"");
    assert.deepEqual(
      data("part", "part_5"),
      { type: "tool", ...Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`k${index}`, { _meta: { orvlet: { index } } }])) },
    );
    const part6 = (db.prepare("SELECT data FROM part WHERE id = 'part_6'").get() as { data: string }).data;
    assert.deepEqual(JSON.parse(part6)._meta, { orvlet: true }, "a boolean stays a boolean");
    assert.match(part6, /"orvlet":12345678901234567890\.125/, "the stored number keeps its digits");
    assert.doesNotMatch(part6, /"zcode"/);
    assert.deepEqual(snapshot(db, "SELECT agent FROM model_usage"), [{ agent: "orvlet-agent" }]);

    const tables = ["session", "input_history", "message", "part", "model_usage"];
    const before = tables.map((table) => snapshot(db, `SELECT * FROM ${table} ORDER BY rowid`));
    runSqliteSessionMigrations(db, ":memory:");
    assert.deepEqual(tables.map((table) => snapshot(db, `SELECT * FROM ${table} ORDER BY rowid`)), before);
  } finally {
    db.close();
  }
});

test("session store: a project with only local sessions moves its permissions with them", () => {
  const db = sessionDatabaseBeforeCleanup();
  try {
    insertSession(db, "sess_local", OLD, null);
    db.prepare(
      "INSERT INTO permission (project_id, time_created, time_updated, data) VALUES ('proj_home-user-.zcode-workspace-default', 1, 1, '{\"mode\":\"build\"}')",
    ).run();
    runSqliteSessionMigrations(db, ":memory:");
    assert.deepEqual(snapshot(db, "SELECT project_id, data FROM permission"), [
      { project_id: "proj_home-user-.orvlet-workspace-default", data: '{"mode":"build"}' },
    ]);
  } finally {
    db.close();
  }
});

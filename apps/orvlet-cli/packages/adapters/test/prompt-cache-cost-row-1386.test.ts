// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/prompt-cache-cost-row-1386.test.ts
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runSqliteSessionMigrations } from "../src/storage/session-store/migration-runner.ts";
import { recordModelUsage, queryTaskUsage } from "../src/storage/session-store/repositories/usage.ts";

function databaseWithTaskUsage(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    create table session (id text primary key, parent_id text);
    create table session_entry (id text primary key, session_id text, type text, time_created integer, time_updated integer, data text);
    create table model_usage (
      id text primary key,
      session_id text not null,
      started_at integer not null,
      query_source text not null,
      status text not null,
      input_tokens integer not null default 0,
      output_tokens integer not null default 0,
      reasoning_tokens integer not null default 0,
      cache_creation_input_tokens integer not null default 0,
      cache_read_input_tokens integer not null default 0,
      computed_total_tokens integer not null default 0,
      provider_total_tokens integer,
      provider_id text not null,
      model_id text not null,
      agent text,
      cost_usd real,
      cache_miss_cause text,
      cache_miss_request_id text,
      provider_metadata_json text
    );
    insert into session values ('task-root', null), ('child-1', 'task-root');
    insert into model_usage (
      id, session_id, started_at, query_source, status, input_tokens, output_tokens,
      computed_total_tokens, provider_id, model_id, agent, cache_miss_cause
    ) values
      ('request-root', 'task-root', 100, 'main_turn', 'completed', 1000, 5, 1005,
       'provider-a', 'model-a', 'orvlet-agent', 'model_changed'),
      ('request-child', 'child-1', 200, 'main_turn', 'completed', 1200, 8, 1208,
       'provider-b', 'model-b', 'orvlet-general-purpose', 'likely_expired');
  `);
  return db;
}

// Root cause of the 2026-10-20 failures: this hand-rolled fixture predated row 1357, which made queryTaskUsage read
// provider_metadata_json (present in the real schema since migration 0010). Keep the fixture a faithful subset.
test("the usage fixture is a subset of the migrated model_usage schema and has every column queryTaskUsage reads", () => {
  const fixture = databaseWithTaskUsage();
  const migrated = new DatabaseSync(":memory:");
  try {
    runSqliteSessionMigrations(migrated, ":memory:");
    const columns = (db: DatabaseSync) =>
      new Set((db.prepare("pragma table_info(model_usage)").all() as Array<{ name: string }>).map((row) => row.name));
    const fixtureColumns = columns(fixture);
    const migratedColumns = columns(migrated);
    for (const name of fixtureColumns) assert.ok(migratedColumns.has(name), `fixture column ${name} is not migrated`);
    assert.ok(fixtureColumns.has("provider_metadata_json"));
  } finally {
    fixture.close();
    migrated.close();
  }
});

test("/cost returns each stored cache miss for the task and its child sessions", async () => {
  const db = databaseWithTaskUsage();
  try {
    const usage = await queryTaskUsage(db, { sessionID: "task-root" });
    assert.deepEqual(
      usage.cacheMisses!.map(({ requestId, sessionId, depth, agentType, cause }) => ({
        requestId,
        sessionId,
        depth,
        agentType,
        cause,
      })),
      [
        {
          requestId: "request-child",
          sessionId: "child-1",
          depth: 1,
          agentType: "general-purpose",
          cause: "likely_expired",
        },
        {
          requestId: "request-root",
          sessionId: "task-root",
          depth: 0,
          agentType: "",
          cause: "model_changed",
        },
      ],
    );
  } finally {
    db.close();
  }
});

test("a migrated usage upsert preserves the completed cause and physical request without changing costs", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    runSqliteSessionMigrations(db, ":memory:");
    db.prepare(`insert into session (id, project_id, slug, directory, title, version, time_created, time_updated)
      values ('task', 'project', 'task', '/project', 'Task', '1', 1, 1)`).run();
    const request = { id: "logical-fact", logicalRequestId: "logical", sessionID: "task",
      querySource: "main_turn", providerId: "provider", modelId: "model", status: "running",
      startedAt: Date.now(), inputTokens: 1000, outputTokens: 5, costUsd: 0.25 };
    await recordModelUsage(db, request as never);
    assert.equal((await queryTaskUsage(db, { sessionID: "task" })).cacheMisses!.length, 0);
    await recordModelUsage(db, { ...request, status: "completed", cacheMissCause: "model_changed",
      cacheMissRequestId: "physical-final-attempt" } as never);
    const usage = await queryTaskUsage(db, { sessionID: "task" });
    assert.equal(usage.cacheMisses![0]?.requestId, "physical-final-attempt");
    assert.equal(usage.cacheMisses![0]?.cause, "model_changed");
    assert.equal(usage.models[0]?.requestCount, 1);
    assert.equal(usage.models[0]?.costUsd, 0.25);
    assert.equal(usage.models[0]?.inputTokens, 1000);
    await assert.rejects(recordModelUsage(db, { ...request, cacheMissCause: "invented" } as never));
    assert.equal((await queryTaskUsage(db, { sessionID: "task" })).cacheMisses![0]?.cause, "model_changed");
  } finally { db.close(); }
});

test("cost attribution is bounded and excludes failed and auxiliary requests", async () => {
  const db = databaseWithTaskUsage();
  try {
    const insert = db.prepare(`insert into model_usage (id, session_id, started_at, query_source, status,
      provider_id, model_id, cache_miss_cause, cache_miss_request_id) values (?, 'task-root', ?, ?, ?,
      'provider', 'model', 'other', ?)`);
    for (let index = 0; index < 205; index++) insert.run(`fact-${index}`, 1000 + index, "main_turn", "completed", `physical-${index}`);
    insert.run("failed", 9999, "main_turn", "error", "failed-attempt");
    insert.run("auxiliary", 9998, "compact", "completed", "compact-attempt");
    const usage = await queryTaskUsage(db, { sessionID: "task-root" });
    assert.equal(usage.cacheMisses!.length, 200);
    assert.equal(usage.cacheMissesTruncated, true);
    assert.equal(usage.cacheMisses![0]?.requestId, "physical-204");
    assert.equal(usage.cacheMisses!.some((row) => row.requestId.endsWith("attempt")), false);
  } finally { db.close(); }
});

test("row3222: descendant projection includes external runs without model_usage and ignores invalid run entries", async () => {
  const db = databaseWithTaskUsage();
  try {
    db.prepare("insert into session values (?, ?)").run("external-only", "child-1");
    const run = { version: 1, runId: "external-run", turnNumber: 1, ai: { runner: "external", id: "pi-one", integration: "pi", title: "Pi one", location: "agent" },
      workspaceKey: "/fixture", cwd: "/fixture", status: "completed", startedAt: 1, endedAt: 2 };
    db.prepare("insert into session_entry values (?, ?, ?, ?, ?, ?)").run("valid", "external-only", "ai_run", 1, 2, JSON.stringify(run));
    db.prepare("insert into session_entry values (?, ?, ?, ?, ?, ?)").run("invalid", "child-1", "ai_run", 1, 2, '{}');
    const usage = await queryTaskUsage(db, { sessionID: "task-root" });
    assert.deepEqual(usage.descendantAiUsage, [{ sessionId: "external-only", runs: [run], models: [] }]);
  } finally { db.close(); }
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runSqliteSessionMigrations } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/migration-runner.ts";
import { SQLITE_MIGRATIONS } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/migrations.ts";

const migrationId = "0020_provider_model_selection";
const knownHistoricalChecksum =
  "681180b4fcb497e13289b6970021678f24c975efdf3538777541105c5b2b444e";
const currentChecksum =
  "d0e577387a687585cc354bf530f56429ab8c7049abd5de87a5682e37bebd3460";

function checksum(sql) {
  return createHash("sha256").update(sql.trim()).digest("hex");
}

function createLedger(database, migration20Checksum) {
  database.exec(`
    create table schema_migration (
      id text primary key,
      checksum text not null,
      app_version text,
      time_applied integer not null
    )
  `);
  const insert = database.prepare(
    "insert into schema_migration (id, checksum, app_version, time_applied) values (?, ?, ?, ?)",
  );
  for (const migration of SQLITE_MIGRATIONS) {
    insert.run(
      migration.id,
      migration.id === migrationId ? migration20Checksum : checksum(migration.sql),
      migration.appVersion,
      1,
    );
  }
}

function readLedger(database) {
  return database
    .prepare("select id, checksum, app_version, time_applied from schema_migration order by id")
    .all();
}

test("keeps the current 0020 migration SQL pinned", () => {
  const migration = SQLITE_MIGRATIONS.find((candidate) => candidate.id === migrationId);
  assert.ok(migration);
  assert.equal(checksum(migration.sql), currentChecksum);
});

test("accepts the pinned pre-translation checksum without rewriting the ledger", () => {
  const database = new DatabaseSync(":memory:");
  try {
    createLedger(database, knownHistoricalChecksum);
    const before = readLedger(database);

    runSqliteSessionMigrations(database, ":memory:");

    assert.deepEqual(readLedger(database), before);
    assert.equal(
      database.prepare("select checksum from schema_migration where id = ?").get(migrationId)
        .checksum,
      knownHistoricalChecksum,
    );
  } finally {
    database.close();
  }
});

test("continues rejecting an unknown checksum without changing the ledger", () => {
  const database = new DatabaseSync(":memory:");
  const unknownChecksum = "f".repeat(64);
  try {
    createLedger(database, unknownChecksum);
    const before = readLedger(database);

    assert.throws(
      () => runSqliteSessionMigrations(database, ":memory:"),
      (error) => error.kind === "checksum_mismatch" && error.migrationId === migrationId,
    );

    assert.deepEqual(readLedger(database), before);
  } finally {
    database.close();
  }
});

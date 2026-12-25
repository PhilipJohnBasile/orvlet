// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/session-task-tier-atomic.test.ts
// Deferred task tier promotion uses this transaction so an unavailable tier never leaves an empty session.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { ProjectId, SessionId } from "@orvlet/contracts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.ts";

async function withStore(run: (store: SqliteSessionStore, dbPath: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-session-tier-atomic-"));
  const dbPath = join(directory, "sessions.db");
  const store = await SqliteSessionStore.openStartup({ dbPath });
  try {
    await run(store, dbPath);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function session(id: string) {
  return {
    id: id as SessionId,
    projectID: "project" as ProjectId,
    slug: id,
    directory: "/tmp/project",
    title: "Draft title",
    version: "test",
  };
}

function tierEntry(sessionId: string) {
  const timestamp = Date.now();
  return {
    id: `${sessionId}:runtime:task_service_tier`,
    sessionID: sessionId as SessionId,
    type: "runtime/task_service_tier",
    touchSession: false,
    time: { created: timestamp, updated: timestamp },
    data: { selection: "flex" },
  } as const;
}

test("session and staged tier commit together", async () => {
  await withStore(async (store) => {
    const created = await store.createSessionWithEntries({
      session: session("tier_atomic_success"),
      entries: [tierEntry("tier_atomic_success")],
    });

    assert.equal(created.id, "tier_atomic_success");
    assert.deepEqual(
      (await store.sessionEntries({ sessionID: created.id, type: "runtime/task_service_tier" })).map(
        (entry) => entry.data,
      ),
      [{ selection: "flex" }],
    );
  });
});

test("a tier insert failure rolls the new session row back", async () => {
  await withStore(async (store, dbPath) => {
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TRIGGER reject_initial_task_tier
      BEFORE INSERT ON session_entry
      WHEN NEW.type = 'runtime/task_service_tier'
      BEGIN
        SELECT RAISE(ABORT, 'simulated task-tier persistence failure');
      END;
    `);
    raw.close();

    await assert.rejects(
      store.createSessionWithEntries({
        session: session("tier_atomic_failure"),
        entries: [tierEntry("tier_atomic_failure")],
      }),
      /simulated task-tier persistence failure/,
    );

    assert.equal(await store.getSession("tier_atomic_failure" as SessionId), null);
    assert.deepEqual(
      await store.sessionEntries({ sessionID: "tier_atomic_failure" as SessionId }),
      [],
    );
  });
});

test("initial entries cannot be attached to a different session", async () => {
  await withStore(async (store) => {
    await assert.rejects(
      store.createSessionWithEntries({
        session: session("tier_atomic_owner"),
        entries: [tierEntry("tier_atomic_other")],
      }),
      /Initial session entries must belong to the new session/,
    );
    assert.equal(await store.getSession("tier_atomic_owner" as SessionId), null);
    assert.equal(await store.getSession("tier_atomic_other" as SessionId), null);
  });
});

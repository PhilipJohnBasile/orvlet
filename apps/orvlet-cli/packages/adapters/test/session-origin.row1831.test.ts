// Session origin (specs/composer-resume-session.md): the session store keeps how a session started,
// and a row written before migration 0010 reads as `app`. Run with:
// cd apps/orvlet-cli/packages/adapters && pnpm exec tsx --test test/session-origin.row1831.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { ProjectId, SessionId } from "@orvlet/contracts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.ts";

async function withStore(run: (store: SqliteSessionStore, dbPath: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-session-origin-"));
  const dbPath = join(directory, "sessions.db");
  const store = await SqliteSessionStore.openStartup({ dbPath });
  try {
    await run(store, dbPath);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function session(id: string, origin?: "app" | "cli") {
  return {
    id: id as SessionId,
    projectID: "project" as ProjectId,
    slug: id,
    directory: "/tmp/project",
    title: id,
    version: "test",
    ...(origin ? { origin } : {}),
  };
}

test("a CLI session stores origin cli and an unmarked session stores app", async () => {
  await withStore(async (store) => {
    const cli = await store.createSession(session("sess_cli", "cli"));
    const app = await store.createSession(session("sess_app"));
    assert.equal(cli.origin, "cli");
    assert.equal(app.origin, "app");
    assert.equal((await store.getSession("sess_cli" as SessionId))?.origin, "cli");
    assert.deepEqual(
      (await store.listSessions({ directory: "/tmp/project" })).map((row) => [row.id, row.origin]).sort(),
      [["sess_app", "app"], ["sess_cli", "cli"]],
    );
  });
});

test("the migration default for a row written before the origin field is app", async () => {
  await withStore(async (store, dbPath) => {
    await store.createSession(session("sess_legacy"));
    const raw = new DatabaseSync(dbPath);
    const column = raw
      .prepare("select name, dflt_value as fallback from pragma_table_info('session') where name = 'origin'")
      .get() as { name: string; fallback: string } | undefined;
    raw.close();
    assert.equal(column?.fallback, "'app'");
    assert.equal((await store.getSession("sess_legacy" as SessionId))?.origin, "app");
  });
});

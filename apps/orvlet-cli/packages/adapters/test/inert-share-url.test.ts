// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/inert-share-url.test.ts
// `session.share_url` belonged to hosted conversation publishing. The column stays so existing databases
// open unchanged, but new sessions store NULL and upserts or updates never overwrite a stored value
// (specs/vendor-service-removal.md, "Inert historical columns").
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { CreateSessionInput, ProjectId, SessionId } from "@orvlet/contracts";
import { runSqliteSessionMigrations } from "../src/storage/session-store/migration-runner.ts";
import {
  createSession,
  updateSession,
} from "../src/storage/session-store/repositories/sessions.ts";

test("share_url is never written and a historical value survives upserts and updates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-share-url-"));
  const dbPath = join(dir, "sessions.db");
  const db = new DatabaseSync(dbPath);
  try {
    runSqliteSessionMigrations(db, dbPath);
    const input: CreateSessionInput = {
      id: "ses_share" as SessionId,
      projectID: "prj_share" as ProjectId,
      slug: "share",
      directory: dir,
      title: "Share",
      version: "test",
    };
    const readShareUrl = () =>
      (db.prepare("select share_url from session where id = ?").get(input.id) as {
        share_url: string | null;
      }).share_url;

    const created = createSession(db, input);
    assert.equal(readShareUrl(), null);
    assert.equal("shareURL" in created, false);

    db.prepare("update session set share_url = ? where id = ?").run(
      "https://example.invalid/share/historical",
      input.id,
    );
    createSession(db, { ...input, title: "Share again" });
    await updateSession(db, { id: input.id, title: "Renamed" });
    assert.equal(readShareUrl(), "https://example.invalid/share/historical");
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

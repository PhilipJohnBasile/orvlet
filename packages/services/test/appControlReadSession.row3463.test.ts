import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  appControlOperationSchema,
  orvletAppControlResponseSchema,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import { createAppControlHost } from "../src/session/appControlHost.js";
import { hostSessionDbPath } from "../src/session/appControlReadSession.js";
import { sharedExtractionWorker } from "../src/extraction/extractionWorkerClient.js";

const local = { workspacePath: "/same", workspaceKey: "/same" };
const remote = {
  workspacePath: "/same",
  workspaceKey: "ssh:a",
  workspaceIdentity: "ssh:a",
  remoteSessionId: "connection",
};
const operation = {
  kind: "read_session",
  sessionId: "source",
  view: "messages",
  limit: 2,
} as const;
const fail = () => {
  throw new Error("Reading history must not activate a task or relay a command");
};

test("ReadSession resolves only Host paths and refuses an unconfigured reader", async () => {
  assert.equal(hostSessionDbPath({}, "/profile"), "/profile/.orvlet/cli/db/db.sqlite");
  assert.equal(
    hostSessionDbPath({ ORVLET_SESSION_DB_PATH: "~/custom" }, "/profile"),
    "/profile/custom",
  );
  assert.equal(hostSessionDbPath({ ORVLET_SESSION_DB_PATH: "project/db" }, "/profile"), undefined);
  assert.equal(hostSessionDbPath({ ORVLET_SESSION_DB: "/custom/db" }, "/profile"), "/custom/db");
  const host = createAppControlHost({ tasks: fail, emit: fail });
  const result = await host.handle({ workspace: local, sessionId: "caller", operation });
  assert.ok(!result.ok && result.code === "unavailable");
  host.dispose();
});

test("ReadSession rejects caller-controlled paths, scope, views and limits at the wire", () => {
  assert.ok(appControlOperationSchema.safeParse(operation).success);
  for (const change of [
    { dbPath: "other" },
    { workspace: local },
    { callerId: "other" },
    { view: "raw" },
    { limit: 0 },
    { limit: 101 },
  ]) {
    assert.equal(appControlOperationSchema.safeParse({ ...operation, ...change }).success, false);
  }
});

test("ReadSession uses the cold DB, stable active history and exact scope without invoking the task service", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "read-session-"));
  const sessionDbPath = join(home, "db.sqlite");
  const db = new DatabaseSync(sessionDbPath);
  t.after(async () => {
    sharedExtractionWorker().dispose();
    db.close();
    await rm(home, { recursive: true, force: true });
  });
  db.exec(
    "CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, workspace_id TEXT, revert TEXT, time_deleted INTEGER, unread INTEGER);" +
      "CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, sequence INTEGER, time_created INTEGER, data TEXT);" +
      "CREATE TABLE part(id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, sequence INTEGER, time_created INTEGER, data TEXT);" +
      "INSERT INTO session VALUES('source','/same',NULL,NULL,NULL,7),('caller','/same',NULL,NULL,NULL,4),('other','/same',NULL,NULL,NULL,0)",
  );
  const add = (n: number, text: string, info = {}, extra = {}) => {
    db.prepare("INSERT INTO message VALUES(?,'source',?,?,?)").run(
      "m" + n,
      n,
      n,
      JSON.stringify({ role: n % 2 ? "user" : "assistant", ...info }),
    );
    db.prepare("INSERT INTO part VALUES(?,'source',?,1,?,?)").run(
      "p" + n,
      "m" + n,
      n,
      JSON.stringify({ type: "text", text, ...extra }),
    );
  };
  add(1, "Question-1");
  add(2, "Answer-1");
  add(3, "private", {
    semantics: { providerVisibility: "hidden", source: "composer_shell_private" },
  });
  add(4, "internal", { visibility: "model-only" });
  add(5, "private", { semantics: { transcriptVisibility: "hidden" } });
  add(6, "<system-reminder>marker</system-reminder>");
  add(7, "internal", { content: "fallback" }, { synthetic: true });
  add(8, "internal", {}, { type: "reasoning" });
  add(9, "Question-2");
  add(10, "Answer-2");
  add(11, "previous branch");
  add(12, "abandoned");
  add(13, "Question-3");
  add(14, "Answer-3");
  const rewind = JSON.stringify({
    kind: "conversation_rewind",
    targetMessageID: "m11",
    branchCutAfterMessageID: "m12",
  });
  db.prepare("UPDATE session SET revert=? WHERE id='source'").run(rewind);
  let permitted = true;
  let revokeAt = 0;
  let reads = 0;
  const host = createAppControlHost({
    tasks: fail,
    emit: fail,
    sessionDbPath,
    authorizeSessionRead: async (_workspace, caller, target) => {
      reads++;
      return reads !== revokeAt && permitted && caller !== target && target === "source";
    },
  });
  t.after(() => host.dispose());
  const read = async (
    cursor?: string,
    workspace: OrvletWorkspaceRef = local,
    sessionId = "caller",
  ) =>
    orvletAppControlResponseSchema.parse(
      await host.handle({
        workspace,
        sessionId,
        operation: { ...operation, ...(cursor ? { cursor } : {}) },
      }),
    );
  const page = async (cursor?: string, workspace: OrvletWorkspaceRef = local) => {
    const result = await read(cursor, workspace);
    assert.ok(result.ok && result.sessionPage, JSON.stringify(result));
    assert.ok(Buffer.byteLength(JSON.stringify(result.sessionPage)) <= 12000);
    return result.sessionPage;
  };
  const stale = async (
    cursor: string,
    workspace: OrvletWorkspaceRef = local,
    caller = "caller",
  ) => {
    const result = await read(cursor, workspace, caller);
    assert.ok(!result.ok && result.code === "stale_cursor");
  };
  const before = db.prepare("SELECT * FROM session").all();
  const first = await page();
  assert.equal(reads, 2);
  assert.equal(first.totalVisibleCount, 6);
  assert.ok(first.nextCursor);
  assert.deepEqual(
    first.messages.map((m) => m.text),
    ["Question-1", "Answer-1"],
  );
  add(15, "late append");
  const next = await page(first.nextCursor);
  assert.ok(next.nextCursor);
  assert.deepEqual(
    next.messages.map((m) => m.text),
    ["Question-2", "Answer-2"],
  );
  const last = await page(next.nextCursor);
  assert.deepEqual(
    last.messages.map((m) => m.text),
    ["Question-3", "Answer-3"],
  );
  assert.equal(last.nextCursor, null);
  assert.equal(last.hasMore, false);
  assert.deepEqual(db.prepare("SELECT * FROM session").all(), before);
  revokeAt = reads + 2;
  assert.equal((await read()).ok, false, "lost access before returning");
  const forbidden = await host.handle({ workspace: local, sessionId: "source", operation });
  assert.equal(forbidden.ok, false);
  const changed = JSON.stringify({
    kind: "conversation_rewind",
    targetMessageID: "m11",
    branchCutAfterMessageID: "m12",
    branchGeneration: 2,
  });
  db.prepare("UPDATE session SET revert=? WHERE id='source'").run(changed);
  await stale(first.nextCursor);
  db.prepare("UPDATE session SET revert=? WHERE id='source'").run(rewind);
  await stale("not-a-cursor");
  await stale(first.nextCursor, local, "other");
  db.prepare("UPDATE part SET data=? WHERE id='p1'").run(
    JSON.stringify({ type: "text", text: "edited" }),
  );
  await stale(first.nextCursor);
  assert.equal((await read(undefined, remote)).ok, false);
  db.exec("UPDATE session SET workspace_id='ssh:a' WHERE id='source'");
  assert.equal((await read(undefined, remote)).ok, false);
  db.exec("UPDATE session SET workspace_id='ssh:a' WHERE id='caller'");
  const remotePage = await page(undefined, remote);
  await stale(remotePage.nextCursor!, { ...remote, remoteSessionId: "changed" });
  assert.equal((await read(undefined, { ...remote, workspaceKey: "wrong" })).ok, false);
  permitted = false;
  assert.equal((await read(undefined, remote)).ok, false);
  permitted = true;
  db.exec("UPDATE session SET time_deleted=1 WHERE id='caller'");
  assert.equal((await read(undefined, remote)).ok, false);
  db.exec(
    "UPDATE session SET time_deleted=NULL,workspace_id=NULL, revert=NULL; DELETE FROM part; DELETE FROM message",
  );
  const large = "📝".repeat(4200);
  add(21, large);
  add(22, "api_key=sk-1234567890abcdefghijklmnopqrst");
  const a = await page();
  assert.ok(a.nextCursor);
  const b = await page(a.nextCursor);
  assert.equal(a.messages[0]!.text + b.messages[0]!.text, large);
  assert.equal(b.messages[0]!.id, a.messages[0]!.id);
  assert.doesNotMatch(JSON.stringify(b), /sk-1234/u);
  assert.equal(b.messages[1]?.text.includes("[REDACTED]"), true);
  db.exec(
    "CREATE TABLE local_setting(scope TEXT, scope_id TEXT, namespace TEXT, key TEXT, value TEXT); INSERT INTO local_setting VALUES('storage','global','encryption','mode','encrypted')",
  );
  const sealed = await read();
  assert.ok(!sealed.ok && sealed.code === "unavailable");
  assert.ok(!JSON.stringify(sealed).includes(home));
  db.exec("DELETE FROM local_setting");
  db.exec("UPDATE session SET revert='bad' WHERE id='source'");
  assert.equal((await read()).ok, false);
});

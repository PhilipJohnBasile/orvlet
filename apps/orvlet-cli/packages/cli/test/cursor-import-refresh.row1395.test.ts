import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { openStartupSqliteSessionStore } from "../../adapters/src/storage/session-store/sqlite-session-store.ts";
import { importOrvletTaskBundle } from "../../bootstrap/src/cli-task-store.ts";
import { refreshOrvletCursorImport } from "../../bootstrap/src/cursor-import-refresh.ts";
import { readCursorConversation, resolveCursorChatDatabasePath } from "../src/cursor-chat-database.v153-row-1395.ts";
import { refreshCursorImportBeforeResume } from "../src/cursor-import-refresh.ts";
import { createTaskCommandDeps } from "../src/task-command-deps.ts";
import { handleImportCommand } from "../src/command-center/handlers/import.ts";
import { resolveResumeSession } from "../src/resume.ts";
import { buildTaskBundle } from "@orvlet/shared/task-bundle";

async function fixture(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), "cursor-refresh-"));
  const path = resolveCursorChatDatabasePath(home)!;
  await mkdir(dirname(path), { recursive: true });
  const cursor = new DatabaseSync(path);
  cursor.exec("create table cursorDiskKV (key text primary key, value text not null)");
  const write = (text: string[]) => cursor.prepare("insert or replace into cursorDiskKV values (?, ?)")
    .run("composerData:selected", JSON.stringify({ composerId: "selected", name: "Selected", conversation:
      text.map((text, i) => ({ type: i % 2 === 0 ? 1 : 2, text })) }));
  const readSource = async () => {
    const result = await readCursorConversation("selected", { homeDirectory: home });
    if (!result.ok || result.warnings.length) throw new Error("Source unavailable");
    return result.bundle;
  };
  write(["source user", "source answer"]);
  const store = openStartupSqliteSessionStore({ dbPath: join(home, "orvlet.db") });
  t.after(async () => { store.close(); cursor.close(); await rm(home, { recursive: true, force: true }); });
  const created = await importOrvletTaskBundle({ sessionStore: store, directory: home, bundle: await readSource(),
    fileName: "Cursor conversation selected", cursorSource: { composerId: "selected", owner: home } });
  const sessionId = created.sessionId;
  const refresh = (extra = {}) => refreshOrvletCursorImport({ sessionStore: store, sessionId, directory: home, owner: home, readSource, ...extra });
  const messages = () => store.messages({ sessionID: sessionId as never });
  return { home, cursor, store, sessionId, write, readSource, refresh, messages };
}

test("selected Cursor resume atomically appends source entries without changing local continuation or user overrides", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.refresh(), "unchanged");
  await f.store.updateSession({ id: f.sessionId as never, title: "My title", titleSource: "custom", permission: { deny: [{ toolName: "*" }] } });
  await f.store.saveMessage({ id: "local-user" as never, sessionID: f.sessionId as never, role: "user", agent: "orvlet-agent", time: { created: Date.now() + 5 } });
  await f.store.savePart({ id: "local-text" as never, messageID: "local-user" as never, sessionID: f.sessionId as never, type: "text", text: "LOCAL CONTINUATION" });
  const before = await f.messages();
  const session = await f.store.getSession(f.sessionId as never);
  f.write(["source user", "source answer", "new source question", "new source answer"]);
  let refreshed = false;
  const id = await resolveResumeSession({ continueSession: false, resumeSessionId: f.sessionId }, f.home, { HOME: f.home }, {
    createOrvletApp: (() => { throw new Error("Must not create an app"); }) as never,
    refreshResumeSession: async () => { assert.equal(await f.refresh(), "refreshed"); refreshed = true; },
  });
  assert.equal(id, f.sessionId); assert.equal(refreshed, true);
  const after = await f.messages();
  assert.deepEqual(after.slice(1, before.length), before.slice(1));
  assert.equal(after.length, before.length + 2);
  const last = after.at(-1)!.info;
  assert.equal(last.role === "assistant" && last.parentID, after.at(-2)?.info.id);
  const refreshedSession = await f.store.getSession(f.sessionId as never);
  assert.deepEqual({ ...refreshedSession, time: session!.time }, session);
  assert.ok(refreshedSession!.time.updated >= session!.time.updated);
  assert.equal(await f.refresh(), "unchanged");
  assert.deepEqual(await f.messages(), after);
});

test("historical edits, corrupt sources and unauthorized owner/directory preserve last known good history", async (t) => {
  const f = await fixture(t); const before = await f.messages();
  await assert.rejects(f.refresh({ owner: join(f.home, "other-owner") }), /ownership/u);
  await assert.rejects(f.refresh({ directory: join(f.home, "other-workspace") }), /ownership/u);
  f.write(["edited old source", "source answer"]);
  await assert.rejects(f.refresh(), /Earlier Cursor history changed/u);
  f.cursor.prepare("update cursorDiskKV set value = ?").run("{broken");
  await assert.rejects(f.refresh());
  assert.deepEqual(await f.messages(), before);
});

test("a stale transcript snapshot cannot commit a source revision, and retry adds no duplicates", async (t) => {
  const f = await fixture(t);
  f.write(["source user", "source answer", "new question"]);
  await assert.rejects(f.refresh({ readSource: async () => {
    await f.store.saveMessage({ id: "concurrent-user" as never, sessionID: f.sessionId as never, role: "user", agent: "orvlet-agent", time: { created: Date.now() } });
    return f.readSource();
  } }), /task changed/u);
  const before = await f.messages();
  assert.equal(await f.refresh(), "refreshed");
  const after = await f.messages(); assert.equal(after.length, before.length + 1);
  assert.equal(await f.refresh(), "unchanged"); assert.deepEqual(await f.messages(), after);
});

test("failed transaction rolls back appended messages and provenance together", async (t) => {
  const f = await fixture(t); const before = await f.messages();
  const db = new DatabaseSync(join(f.home, "orvlet.db"));
  db.exec("create trigger refuse_refresh before insert on message when new.id like '%_cursor_%_1' begin select raise(abort, 'fixture refresh failure'); end");
  f.write(["source user", "source answer", "new question", "new answer"]);
  await assert.rejects(f.refresh(), /fixture refresh failure/u);
  assert.deepEqual(await f.messages(), before);
  db.exec("drop trigger refuse_refresh"); db.close();
  assert.equal(await f.refresh(), "refreshed"); assert.equal(await f.refresh(), "unchanged");
});

test("unlinked file imports and new chats do not read external history", async (t) => {
  const f = await fixture(t);
  const created = await importOrvletTaskBundle({ sessionStore: f.store, directory: f.home, fileName: "file.json",
    bundle: buildTaskBundle({ title: "snapshot", entries: [], exportedAt: new Date() }) });
  assert.equal(await refreshOrvletCursorImport({ sessionStore: f.store, sessionId: created.sessionId, directory: f.home, owner: f.home,
    readSource: async () => { throw new Error("Must not scan"); } }), "snapshot");
  assert.equal(await resolveResumeSession({ continueSession: false }, f.home, { HOME: f.home }, {
    refreshResumeSession: async () => { throw new Error("Must not read"); },
  }), undefined);
});


test("reachable /import cursor persists source identity and the resume wrapper reads the selected real SQLite fixture", async (t) => {
  const f = await fixture(t);
  let opened: string | undefined;
  const api = { importOrvletTaskBundle: (options: Parameters<typeof importOrvletTaskBundle>[0]) => importOrvletTaskBundle({ ...options, sessionStore: f.store }) };
  const deps = createTaskCommandDeps({ deps: { env: { HOME: f.home }, cwd: () => f.home }, interactive: true,
    currentSessionId: () => undefined, bootstrap: async () => api as never });
  await handleImportCommand("cursor selected", { ...deps, getApp: async () => ({} as never), resumeApp: async () => ({} as never) }, async (id) => { opened = id; return {} as never; });
  assert.ok(opened);
  const imported = await f.store.messages({ sessionID: opened as never });
  assert.equal((imported[0]!.info.metadata!.cursorImport as { composerId: string }).composerId, "selected");
  f.write(["source user", "source answer", "automatic new question"]);
  const bootstrap = async () => ({ refreshOrvletCursorImport: (options: Parameters<typeof refreshOrvletCursorImport>[0]) =>
    refreshOrvletCursorImport({ ...options, sessionStore: f.store }) });
  let warnings = 0;
  const logger = { warn: () => { warnings++; } } as never;
  await refreshCursorImportBeforeResume(opened, f.home, { HOME: f.home }, logger, bootstrap);
  const after = await f.store.messages({ sessionID: opened as never });
  assert.equal(after.length, imported.length + 1); assert.equal(warnings, 0);
  f.cursor.prepare("delete from cursorDiskKV").run();
  await refreshCursorImportBeforeResume(opened, f.home, { HOME: f.home }, logger, bootstrap);
  assert.equal(warnings, 1); assert.deepEqual(await f.store.messages({ sessionID: opened as never }), after);
});

test("incomplete assistant and active accounting runs refuse automatic refresh", async (t) => {
  const f = await fixture(t);
  f.write(["source user", "source answer", "new question"]);
  await f.store.saveMessage({ id: "running-assistant" as never, sessionID: f.sessionId as never, role: "assistant", agent: "orvlet-agent", mode: "build",
    parentID: "running-parent" as never, path: { cwd: f.home, root: f.home }, time: { created: Date.now() }, cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } });
  const before = await f.messages();
  await assert.rejects(f.refresh(), /running task/u); assert.deepEqual(await f.messages(), before);
  const running = before.at(-1)!.info;
  await f.store.saveMessage({ ...running, time: { ...running.time, completed: Date.now() } } as never);
  const activeTurn = { sessionID: f.sessionId as never, turnID: "active" as never, startedAt: Date.now() };
  await f.store.upsertTurnUsage({ ...activeTurn, status: "running" });
  const completed = await f.messages();
  await assert.rejects(f.refresh(), /running task/u); assert.deepEqual(await f.messages(), completed);
  await f.store.upsertTurnUsage({ ...activeTurn, status: "completed", completedAt: Date.now() });
  assert.equal(await f.refresh(), "refreshed");
});

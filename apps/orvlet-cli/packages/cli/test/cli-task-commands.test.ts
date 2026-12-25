// specs/cli-task-commands.md: reachable commands use isolated durable storage without model calls.
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openStartupSqliteSessionStore } from "@orvlet/adapters/storage";
import { buildTaskBundle, serializeTaskBundle } from "@orvlet/shared/task-bundle";
import { listOrvletSessions } from "../../bootstrap/src/sessions.ts";
import { readOrvletSession, setOrvletSessionArchived, readOrvletUsageStats, importOrvletTaskBundle } from "../../bootstrap/src/cli-task-store.ts";
import { loadSessionTranscriptFromStore } from "../../bootstrap/src/session-transcript.ts";
import { createTaskCommandDeps } from "../src/task-command-deps.ts";
import { createCommandCenter } from "../src/command-center/create.ts";
import { parseSlashCommand } from "../src/command-center/slash-commands.ts";
import { parseTaskArgs } from "../src/command-center/handlers/tasks.ts";
import { readTaskCommandFile, writeTaskCommandFile } from "../src/task-command-files.ts";
import { resolveCursorChatDatabasePath } from "../src/cursor-chat-database.v153-row-1395.ts";

async function fixture(t: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-task-commands-"));
  const store = openStartupSqliteSessionStore({ dbPath: join(directory, "tasks.db") });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const bundle = buildTaskBundle({ title: "Example task", exportedAt: new Date(), entries: [{ kind: "user", text: "Please read this" }, { kind: "assistant", text: "A saved answer" }] });
  const first = await importOrvletTaskBundle({ sessionStore: store, directory, bundle, fileName: "source.json" });
  let current = first.sessionId;
  let prompts = 0;
  const app = () => ({ setCustomSessionTitle: async ({ title }: { title: string }) => { await store.updateSession({ id: current as never, title, titleSource: "custom" }); }, sessionId: current, traceId: "trace", resume: async () => ({}), loadSessionTranscript: async () => loadSessionTranscriptFromStore({ sessionId: current as never, sessionStore: store }), submitPrompt: async () => { prompts++; throw new Error("Unexpected model call"); } });
  const deps = createTaskCommandDeps({ deps: { env: { HOME: directory }, cwd: () => directory }, interactive: true, currentSessionId: () => current, bootstrap: async () => ({
    listOrvletSessions: (options) => listOrvletSessions({ ...options, sessionStore: store }),
    readOrvletSession: (options) => readOrvletSession({ ...options, sessionStore: store }),
    setOrvletSessionArchived: (options) => setOrvletSessionArchived({ ...options, sessionStore: store }),
    readOrvletUsageStats: (options) => readOrvletUsageStats({ ...options, sessionStore: store }),
    importOrvletTaskBundle: (options) => importOrvletTaskBundle({ ...options, sessionStore: store }),
  }) });
  const center = (interactive = true) => createCommandCenter({ ...deps, interactive, getApp: async () => app() as never, newApp: async (title) => { const created = await importOrvletTaskBundle({ sessionStore: store, directory, bundle, fileName: "new.json" }); current = created.sessionId; if (title) await app().setCustomSessionTitle({ title }); return app() as never; }, resumeApp: async (id) => { current = id; return app() as never; } });
  const submit = async (text: string, interactive = true) => await center(interactive)({ text } as never, {} as never);
  return { directory, store, bundle, first, deps, submit, current: () => current, prompts: () => prompts };
}

test("task commands are parsed and list/archive/import/export/usage reach durable storage", async (t) => {
  const f = await fixture(t);
  for (const name of ["tasks", "usage", "export", "import"]) assert.equal((parseSlashCommand(`/${name}`) as { name: string }).name, name);
  const listed = await f.submit("/tasks");
  assert.equal(listed.selection?.items[0]?.id, f.first.sessionId);
  assert.equal((await f.submit(`/tasks archive ${f.first.sessionId}`)).exitCode, 1);
  const source = join(f.directory, "conversation with spaces.json");
  await writeFile(source, serializeTaskBundle(f.bundle));
  const imported = await f.submit(`/import "${source}"`);
  assert.match(imported.response ?? "", /Imported.*Nothing was run or sent/su);
  assert.notEqual(f.current(), f.first.sessionId);
  assert.equal(imported.resetSessionProjection, true);
  assert.ok((imported.restoredMessages?.length ?? 0) >= 3);
  await f.submit(`/tasks archive ${f.first.sessionId}`);
  assert.ok((await f.store.getSession(f.first.sessionId as never))?.time.archived);
  assert.equal((await f.submit("/tasks --status archived")).selection?.items[0]?.id, f.first.sessionId);
  await f.submit(`/tasks unarchive ${f.first.sessionId}`);
  assert.equal((await f.store.getSession(f.first.sessionId as never))?.time.archived, undefined);
  await f.submit(`/tasks open ${f.first.sessionId}`);
  assert.equal(f.current(), f.first.sessionId);
  await f.store.saveMessage({ id: "private-message" as never, sessionID: f.first.sessionId as never, role: "user", agent: "orvlet-agent", time: { created: Date.now() }, semantics: { source: "composer_shell_private", providerVisibility: "hidden", kind: "user_prompt", origin: "real_user", uiVisibility: "visible", transcriptVisibility: "visible" } } as never);
  await f.store.savePart({ id: "private-part" as never, sessionID: f.first.sessionId as never, messageID: "private-message" as never, type: "text", text: "PRIVATE_SENTINEL_123" });
  await f.submit("/export --format bundle exported.json");
  const exported = JSON.parse(await readFile(join(f.directory, "exported.json"), "utf8"));
  assert.doesNotMatch(JSON.stringify(exported), /PRIVATE_SENTINEL/u);
  assert.ok(exported.entries.some((entry: { text?: string }) => entry.text === "A saved answer"));
  assert.equal((await stat(join(f.directory, "exported.json"))).mode & 0o777, 0o600);
  await assert.rejects(f.submit("/export --format bundle exported.json"), /already exists/u);
  assert.match((await f.submit("/usage 7d")).response ?? "", /Usage.*last 7 days/su);
  assert.equal((await f.submit("/usage wrong")).exitCode, 1);
  assert.match((await f.submit("/import cursor")).response ?? "", /No Cursor chat history was found at .*state\.vscdb/u);
  assert.equal((await f.submit(`/import "${source}"`, false)).exitCode, 1);
  assert.equal((await f.submit(`/tasks open ${f.first.sessionId}`, false)).exitCode, 1);
  assert.match((await f.submit("/tasks", false)).response ?? "", /Example task/u);
  assert.equal(f.prompts(), 0);
});

test("remote identity never merges with a matching local path and cannot be mutated", async (t) => {
  const f = await fixture(t);
  const remote = await importOrvletTaskBundle({ sessionStore: f.store, directory: f.directory, bundle: f.bundle, fileName: "remote.json" });
  const local = await f.store.getSession(remote.sessionId as never);
  await f.store.createSession({ ...local!, id: "remote-session-one" as never, workspaceID: "remote:one" as never });
  remote.sessionId = "remote-session-one";
  await f.store.updateSession({ id: local!.id, timeArchived: Date.now() });
  assert.equal((await f.deps.listTasks!({})).length, 1);
  assert.equal((await f.deps.listTasks!({ all: true })).length, 2);
  assert.equal((await f.deps.listTasks!({ workspace: "remote:one" }))[0]?.id, remote.sessionId);
  assert.equal((await f.submit(`/tasks open ${remote.sessionId}`)).exitCode, 1);
  assert.equal((await f.submit(`/tasks archive ${remote.sessionId}`)).exitCode, 1);
  await assert.rejects(setOrvletSessionArchived({ sessionStore: f.store, sessionId: remote.sessionId, archived: true }), /window that owns/u);
  assert.equal(f.current(), f.first.sessionId);
});

test("selected files are bounded regular files and exports never overwrite", async (t) => {
  const f = await fixture(t);
  await assert.rejects(readTaskCommandFile(f.directory, f.directory), /regular/u);
  const large = join(f.directory, "large.json");
  await writeFile(large, Buffer.alloc(20 * 1024 * 1024 + 1));
  await assert.rejects(readTaskCommandFile(large, f.directory), /20 MiB/u);
  const output = join(f.directory, "existing.md");
  await writeTaskCommandFile(output, "first");
  await assert.rejects(writeTaskCommandFile(output, "second"), /already exists/u);
  assert.equal(await readFile(output, "utf8"), "first");
});


test("workspace filters accept quoted paths and reject incomplete quotes", () => {
  assert.deepEqual(parseTaskArgs('--workspace "/projects/With Spaces" --status all'), { kind: "list", options: { workspace: "/projects/With Spaces", status: "all" }, query: "" });
  assert.deepEqual(parseTaskArgs('--workspace "unfinished'), { kind: "invalid" });
});


test("an import write failure rolls back the entire new task and preserves existing transcripts", async (t) => {
  const f = await fixture(t);
  const before = await f.store.messages({ sessionID: f.first.sessionId as never });
  const db = new DatabaseSync(join(f.directory, "tasks.db"));
  try {
    db.exec("CREATE TRIGGER fail_import BEFORE INSERT ON part BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END");
    await assert.rejects(importOrvletTaskBundle({ sessionStore: f.store, directory: f.directory, bundle: f.bundle, fileName: "broken.json" }), /fixture write failure/u);
    assert.deepEqual((await f.store.listSessions({ includeArchived: true, limit: 0 })).map((s) => s.id), [f.first.sessionId]);
    assert.deepEqual(await f.store.messages({ sessionID: f.first.sessionId as never }), before);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM message WHERE session_id != ?").get(f.first.sessionId)?.n, 0);
    db.exec("DROP TRIGGER fail_import");
    const recovered = await importOrvletTaskBundle({ sessionStore: f.store, directory: f.directory, bundle: f.bundle, fileName: "retry.json" });
    assert.notEqual(recovered.sessionId, f.first.sessionId);
  } finally { db.close(); }
});

test("stores without atomic import refuse without creating any session", async () => {
  let writes = 0;
  const store = { createSession: async () => { writes++; } };
  const bundle = buildTaskBundle({ title: "Example", exportedAt: new Date(), entries: [{ kind: "user", text: "Hello" }] });
  await assert.rejects(importOrvletTaskBundle({ sessionStore: store as never, directory: "/fixture", bundle, fileName: "task.json" }), /atomically/u);
  assert.equal(writes, 0);
});

test("atomic import rejects existing row identities and mismatched session ownership", async (t) => {
  const f = await fixture(t);
  const original = (await f.store.getSession(f.first.sessionId as never))!;
  const transcript = await f.store.messages({ sessionID: original.id });
  const existing = transcript[0]!;
  const id = "new-import-fixture" as never;
  const session = { ...original, id };
  await assert.rejects(f.store.commitTaskImportBundle({ session: original, messages: [] }), /session already exists/u);
  await assert.rejects(f.store.commitTaskImportBundle({ session, messages: [{ info: { ...existing.info, sessionID: id }, parts: [] }] }), /message already exists/u);
  await assert.rejects(f.store.commitTaskImportBundle({ session, messages: [existing] }), /message identity/u);
  await assert.rejects(f.store.commitTaskImportBundle({ session, messages: [{ info: { ...existing.info, id: "new-message" as never, sessionID: id }, parts: [{ ...existing.parts[0]!, sessionID: id, messageID: "new-message" as never }] }] }), /part already exists/u);
  assert.equal(await f.store.getSession(id), null);
  assert.deepEqual(await f.store.messages({ sessionID: original.id }), transcript);
});


test("dashboard creation and current-task rename use the app owner without model prompts", async (t) => {
  const f = await fixture(t);
  const created = await f.submit('/tasks new "A named task"');
  assert.equal(created.resetSessionProjection, true);
  assert.notEqual(created.sessionId, f.first.sessionId);
  assert.equal((await f.store.getSession(created.sessionId as never))?.title, "A named task");
  assert.equal((await f.submit(`/tasks rename ${f.first.sessionId} Other`)).exitCode, 1);
  assert.equal((await f.store.getSession(f.first.sessionId as never))?.title, "Imported: Example task");
  await f.submit(`/tasks rename ${created.sessionId} "Updated title"`);
  assert.equal((await f.store.getSession(created.sessionId as never))?.title, "Updated title");
  assert.equal((await f.submit(`/tasks rename ${created.sessionId} ${"x".repeat(257)}`)).exitCode, 1);
  assert.equal((await f.submit('/tasks new headless', false)).exitCode, 1);
  assert.equal((await f.submit(`/tasks rename ${created.sessionId} headless`, false)).exitCode, 1);
  assert.equal((await f.submit('/tasks stop', false)).exitCode, 1);
  assert.equal(f.prompts(), 0);
});


test("Cursor import reads a selected local conversation and stores an inert task", async (t) => {
  const f = await fixture(t);
  const dbPath = resolveCursorChatDatabasePath(f.directory);
  assert.ok(dbPath);
  await mkdir(dirname(dbPath), { recursive: true });
  const cursorDb = new DatabaseSync(dbPath);
  cursorDb.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  cursorDb.prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)").run("composerData:command-center", JSON.stringify({
    composerId: "command-center",
    name: "Cursor import fixture",
    createdAt: 10,
    lastUpdatedAt: 20,
    conversation: [{ type: 1, text: "Inspect this file." }, { type: 2, text: "The file is clean." }],
  }));
  cursorDb.close();

  const listed = await f.submit("/import cursor");
  assert.equal(listed.selection?.items.length, 1);
  const importItem = listed.selection?.items[0];
  assert.ok(importItem);
  const imported = await f.submit(importItem.command);
  assert.match(imported.response ?? "", /Imported 3 messages from Cursor/u);
  assert.notEqual(f.current(), f.first.sessionId);
  const transcript = await loadSessionTranscriptFromStore({ sessionId: f.current() as never, sessionStore: f.store });
  assert.ok(transcript.some((message) => message.role === "user" && message.content === "Inspect this file."));
  assert.ok(transcript.some((message) => message.role === "agent" && message.content === "The file is clean."));
  assert.equal(f.prompts(), 0, "import never submits the transcript to a model");
});

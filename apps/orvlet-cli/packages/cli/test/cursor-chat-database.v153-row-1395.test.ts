import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  listCursorConversations,
  readCursorConversation,
  resolveCursorChatDatabasePath,
} from "../src/cursor-chat-database.v153-row-1395.ts";

async function createCursorDatabase(t: test.TestContext) {
  const homeDirectory = await mkdtemp(join(tmpdir(), "orvlet-cursor-import-"));
  const dbPath = resolveCursorChatDatabasePath(homeDirectory, "linux");
  assert.ok(dbPath);
  await mkdir(dirname(dbPath), { recursive: true });
  const database = new DatabaseSync(dbPath);
  database.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  let open = true;
  t.after(() => {
    if (open) database.close();
  });
  t.after(async () => {
    await rm(homeDirectory, { recursive: true, force: true });
  });
  return { dbPath, database, homeDirectory, close: () => { if (open) { database.close(); open = false; } } };
}

function digest(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

test("lists at most the 100 latest Cursor conversations from the local read-only database", async (t) => {
  const fixture = await createCursorDatabase(t);
  const insert = fixture.database.prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)");
  for (let index = 0; index < 125; index += 1) {
    insert.run(`composerData:chat-${index}`, JSON.stringify({
      composerId: `chat-${index}`,
      name: `Conversation ${index}`,
      lastUpdatedAt: index + 1,
      conversation: [{ type: 1, text: `Question ${index}` }],
    }));
  }
  fixture.close();
  const before = digest(await readFile(fixture.dbPath));

  const listed = await listCursorConversations({ homeDirectory: fixture.homeDirectory, platform: "linux" });

  assert.equal(listed.found, true);
  assert.equal(listed.dbPath, fixture.dbPath);
  assert.equal(listed.items.length, 100);
  assert.equal(listed.items[0]?.composerId, "chat-124");
  assert.equal(listed.items.at(-1)?.composerId, "chat-25");
  assert.equal(digest(await readFile(fixture.dbPath)), before, "listing does not change Cursor's database");
});

test("reads header-referenced bubbles and converts them as inert transcript entries", async (t) => {
  const fixture = await createCursorDatabase(t);
  const insert = fixture.database.prepare("INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)");
  insert.run("composerData:conversation-1", JSON.stringify({
    composerId: "conversation-1",
    name: "Split conversation",
    createdAt: 10,
    lastUpdatedAt: 20,
    conversation: [],
    fullConversationHeadersOnly: [
      { bubbleId: "bubble-1", type: 1 },
      { bubbleId: "bubble-2", type: 2 },
    ],
  }));
  insert.run("bubbleId:conversation-1:bubble-1", JSON.stringify({ type: 1, text: "Read this" }));
  insert.run("bubbleId:conversation-1:bubble-2", JSON.stringify({
    type: 2,
    text: "I read it.",
    toolFormerData: { name: "read_file" },
  }));
  fixture.close();
  const before = digest(await readFile(fixture.dbPath));

  const imported = await readCursorConversation("conversation-1", { homeDirectory: fixture.homeDirectory, platform: "linux" });

  assert.equal(imported.ok, true);
  if (!imported.ok) return;
  assert.equal(imported.format, "cursor");
  assert.deepEqual(imported.bundle.entries.map((entry) => [entry.kind, entry.text ?? entry.name]), [
    ["user", "Read this"],
    ["assistant", "I read it."],
    ["tool", "read_file"],
  ]);
  assert.equal(imported.warnings.length, 0);
  assert.equal(digest(await readFile(fixture.dbPath)), before, "import never writes Cursor's database");
});

test("does not treat a missing or unsupported Cursor store as a chat history", async (t) => {
  const homeDirectory = await mkdtemp(join(tmpdir(), "orvlet-cursor-missing-"));
  t.after(async () => await rm(homeDirectory, { recursive: true, force: true }));
  const missing = await listCursorConversations({ homeDirectory, platform: "linux" });
  assert.equal(missing.found, false);
  assert.equal(missing.dbPath, resolveCursorChatDatabasePath(homeDirectory, "linux"));

  const unsupportedFixture = await mkdtemp(join(tmpdir(), "orvlet-cursor-unsupported-"));
  t.after(async () => await rm(unsupportedFixture, { recursive: true, force: true }));
  const unsupportedPath = resolveCursorChatDatabasePath(unsupportedFixture, "linux");
  assert.ok(unsupportedPath);
  await mkdir(dirname(unsupportedPath), { recursive: true });
  const database = new DatabaseSync(unsupportedPath);
  database.exec("CREATE TABLE unrelated (key TEXT, value TEXT)");
  database.close();
  await assert.rejects(
    listCursorConversations({ homeDirectory: unsupportedFixture, platform: "linux" }),
    /supported chat-history table/u,
  );
});

test("resolves only Cursor's supported macOS and Linux database locations", () => {
  assert.equal(
    resolveCursorChatDatabasePath("/Users/example", "darwin"),
    "/Users/example/Library/Application Support/Cursor/User/globalStorage/state.vscdb",
  );
  assert.equal(
    resolveCursorChatDatabasePath("/home/example", "linux"),
    "/home/example/.config/Cursor/User/globalStorage/state.vscdb",
  );
  assert.equal(resolveCursorChatDatabasePath("C:\\Users\\example", "win32"), undefined);
});

// Run with: pnpm exec tsx --test packages/services/test/pluginDatabaseRow340.test.ts
// Row 340 (specs/plugin-surfaces.md, "Plugin database"): each plugin's own SQLite database. The
// statement rule (one statement of an allowed kind; ATTACH, PRAGMA, VACUUM INTO, transactions and a
// second statement refused; extension loading off), params and results, the row, result and file
// limits, private files, the Host's helper process (an endless query stopped after the time limit
// without blocking the Host, the next statement answered by a new helper, data kept through a new
// helper) and the Host's gate (only a surface of an enabled plugin that declares `database`, only
// its own plugin's file).
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createPluginDatabaseHelper,
  PLUGIN_DATABASE_BUSY,
  PLUGIN_DATABASE_RESULT_TOO_LARGE,
  PLUGIN_DATABASE_TIMED_OUT,
  pluginDatabasePath,
  runPluginDatabaseInProcess,
  type PluginDatabaseHelper,
} from "@orvlet/shared/node/plugin-database";
import {
  assertPluginDatabaseStatement,
  PLUGIN_DATABASE_EMPTY_STATEMENT,
  PLUGIN_DATABASE_ONE_STATEMENT,
  PLUGIN_DATABASE_STATEMENT_REFUSED,
  parsePluginDatabaseRequest,
  pluginDatabaseFirstKeyword,
  type PluginDatabaseQueryResult,
} from "@orvlet/shared/plugin-surfaces";
import {
  createPluginManagementService,
  PLUGIN_SURFACE_DATABASE_UNDECLARED,
  PLUGIN_SURFACE_STORAGE_UNDECLARED,
} from "../src/plugins/pluginManagementService.js";

async function tempRoot(t: test.TestContext, prefix: string): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function helperFor(t: test.TestContext, options: Parameters<typeof createPluginDatabaseHelper>[0] = {}): PluginDatabaseHelper {
  const helper = createPluginDatabaseHelper({ timeoutMs: 3_000, ...options });
  t.after(() => helper.stop());
  return helper;
}

const query = (helper: PluginDatabaseHelper, file: string, sql: string, params?: unknown) =>
  helper.run(file, { op: "query", sql, ...(params === undefined ? {} : { params }) }) as Promise<PluginDatabaseQueryResult>;
const exec = (helper: PluginDatabaseHelper, file: string, sql: string, params?: unknown) =>
  helper.run(file, { op: "exec", sql, ...(params === undefined ? {} : { params }) });

test("statement rule: only allowed first keywords, after spaces and comments", () => {
  assert.equal(pluginDatabaseFirstKeyword("  -- note\n /* x */ select 1"), "SELECT");
  assert.equal(pluginDatabaseFirstKeyword("-- only a comment"), null);
  for (const sql of [
    "SELECT 1",
    "values (1)",
    "WITH a AS (SELECT 1) SELECT * FROM a",
    "INSERT INTO t VALUES (1)",
    "REPLACE INTO t VALUES (1)",
    "UPDATE t SET a = 1",
    "DELETE FROM t",
    "CREATE TABLE t (a)",
    "DROP TABLE t",
    "ALTER TABLE t ADD COLUMN b",
  ]) {
    assert.doesNotThrow(() => assertPluginDatabaseStatement(sql), sql);
  }
  for (const sql of [
    "ATTACH DATABASE '/tmp/elsewhere.db' AS other",
    "DETACH other",
    "PRAGMA writable_schema = 1",
    "VACUUM INTO '/tmp/copy.db'",
    "BEGIN",
    "COMMIT",
    "ROLLBACK",
    "SAVEPOINT a",
    "RELEASE a",
    "ANALYZE",
    "REINDEX",
    "EXPLAIN SELECT 1",
    "; ATTACH 'x' AS y",
    "(SELECT 1)",
    "/* hidden */ attach 'x' as y",
  ]) {
    assert.throws(() => assertPluginDatabaseStatement(sql), { message: PLUGIN_DATABASE_STATEMENT_REFUSED }, sql);
  }
  for (const sql of ["", "   ", "-- nothing", "/* nothing */"]) {
    assert.throws(() => assertPluginDatabaseStatement(sql), { message: PLUGIN_DATABASE_EMPTY_STATEMENT }, JSON.stringify(sql));
  }
});

test("requests are validated at runtime: params, names, sizes and no extra fields", () => {
  assert.deepEqual(parsePluginDatabaseRequest({ op: "query", sql: "SELECT ?", params: ["a", 1, true, null] }).params, ["a", 1, true, null]);
  assert.deepEqual(parsePluginDatabaseRequest({ op: "exec", sql: "SELECT :a", params: { a: 1, ":b": "x", $c: null } }).params, {
    a: 1,
    ":b": "x",
    $c: null,
  });
  for (const invalid of [
    { op: "run", sql: "SELECT 1" },
    { op: "query", sql: 1 },
    { op: "query", sql: "SELECT 1", pluginId: "other@local" },
    { op: "query", sql: "SELECT ?", params: [Number.NaN] },
    { op: "query", sql: "SELECT ?", params: [{ nested: true }] },
    { op: "query", sql: "SELECT ?", params: Array.from({ length: 101 }, () => 1) },
    { op: "query", sql: "SELECT :a", params: { "a-b": 1 } },
    { op: "query", sql: `SELECT '${"x".repeat(16_400)}'` },
    { op: "query", sql: "SELECT ?", params: ["x".repeat(1024 * 1024)] },
  ]) {
    assert.throws(() => parsePluginDatabaseRequest(invalid), JSON.stringify(invalid).slice(0, 80));
  }
});

test("the helper runs one statement at a time with params, results and SQLite's own refusals", { timeout: 60_000 }, async (t) => {
  const root = await tempRoot(t, "orvlet-plugin-db-");
  const folder = join(root, "plugin-storage", "v1");
  const file = pluginDatabasePath(folder, "notes@local");
  const helper = helperFor(t);

  assert.deepEqual(await exec(helper, file, "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, done INTEGER, raw BLOB)"), {
    changes: 0,
    lastInsertRowid: 0,
  });
  assert.deepEqual(await exec(helper, file, "INSERT INTO notes (body, done) VALUES (?, ?)", ["first", true]), {
    changes: 1,
    lastInsertRowid: 1,
  });
  assert.deepEqual(await exec(helper, file, "INSERT INTO notes (body, done, raw) VALUES (:body, $done, x'00ff');", { body: "second", done: false }), {
    changes: 1,
    lastInsertRowid: 2,
  });
  assert.deepEqual(await query(helper, file, "SELECT id, body, done, raw FROM notes ORDER BY id -- trailing comment"), {
    columns: ["id", "body", "done", "raw"],
    rows: [
      { id: 1, body: "first", done: 1, raw: null },
      { id: 2, body: "second", done: 0, raw: "AP8=" },
    ],
    truncated: false,
  });
  // A trigger body has semicolons of its own; SQLite decides where the statement ends.
  await exec(helper, file, "CREATE TRIGGER stamp AFTER INSERT ON notes BEGIN UPDATE notes SET done = 0 WHERE id = new.id; END;");

  await assert.rejects(exec(helper, file, "INSERT INTO notes (body) VALUES ('a'); DROP TABLE notes"), { message: PLUGIN_DATABASE_ONE_STATEMENT });
  await assert.rejects(query(helper, file, "SELECT 1; SELECT 2"), { message: PLUGIN_DATABASE_ONE_STATEMENT });
  await assert.rejects(exec(helper, file, "ATTACH DATABASE ? AS other", [join(root, "elsewhere.db")]), {
    message: PLUGIN_DATABASE_STATEMENT_REFUSED,
  });
  await assert.rejects(exec(helper, file, `VACUUM INTO '${join(root, "copy.db")}'`), { message: PLUGIN_DATABASE_STATEMENT_REFUSED });
  await assert.rejects(exec(helper, file, "PRAGMA max_page_count = 100000000"), { message: PLUGIN_DATABASE_STATEMENT_REFUSED });
  await assert.rejects(query(helper, file, "SELECT load_extension('/tmp/x')"), /not authorized/u);
  await assert.rejects(query(helper, file, "SELECT * FROM missing"), /no such table/u);
  assert.deepEqual((await readdir(root)).sort(), ["plugin-storage"], "no statement created another file");
  assert.deepEqual((await query(helper, file, "SELECT count(*) AS n FROM notes")).rows, [{ n: 2 }], "the refused write did nothing");

  // Private files: the folder 0700, the database 0600 (also narrowed back after it was widened).
  assert.equal((await stat(folder)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await chmod(file, 0o644);
  await query(helper, file, "SELECT 1 AS one");
  assert.equal((await stat(file)).mode & 0o777, 0o600);

  // The extensions' in-process engine reads the same file with the same rules.
  const inProcess = (await runPluginDatabaseInProcess(file, { op: "query", sql: "SELECT body FROM notes ORDER BY id" })) as PluginDatabaseQueryResult;
  assert.deepEqual(inProcess.rows, [{ body: "first" }, { body: "second" }]);
  await assert.rejects(runPluginDatabaseInProcess(file, { op: "exec", sql: "ATTACH 'x' AS y" }), { message: PLUGIN_DATABASE_STATEMENT_REFUSED });
  await assert.rejects(runPluginDatabaseInProcess(file, { op: "query", sql: "SELECT 1; SELECT 2" }), { message: PLUGIN_DATABASE_ONE_STATEMENT });
});

test("limits: 1,000 rows, 1 MiB of result and a 32 MiB file", { timeout: 120_000 }, async (t) => {
  const root = await tempRoot(t, "orvlet-plugin-db-limits-");
  const file = pluginDatabasePath(join(root, "v1"), "big@local");
  const helper = helperFor(t, { timeoutMs: 30_000 });
  await exec(helper, file, "CREATE TABLE n (x INTEGER)");
  await exec(helper, file, "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1200) INSERT INTO n SELECT x FROM c");
  const many = await query(helper, file, "SELECT x FROM n ORDER BY x");
  assert.equal(many.rows.length, 1_000);
  assert.equal(many.truncated, true);
  assert.deepEqual(many.rows.at(-1), { x: 1000 });

  await assert.rejects(query(helper, file, "SELECT zeroblob(800000) AS b"), { message: PLUGIN_DATABASE_RESULT_TOO_LARGE });
  await assert.rejects(query(helper, file, "SELECT printf('%.*c', 1100000, 'x') AS s"), { message: PLUGIN_DATABASE_RESULT_TOO_LARGE });
  await assert.rejects(query(helper, file, "SELECT 9223372036854775807 AS big"), /too large/u);

  await exec(helper, file, "CREATE TABLE blobs (b BLOB)");
  await assert.rejects(
    exec(helper, file, "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 40) INSERT INTO blobs SELECT zeroblob(1048576) FROM c"),
    /full/u,
  );
  assert.ok((await stat(file)).size <= 32 * 1024 * 1024, "the file stays within 32 MiB");
  assert.deepEqual((await query(helper, file, "SELECT count(*) AS n FROM blobs")).rows, [{ n: 0 }], "the failed write was rolled back");
});

test("an endless query is stopped without blocking the Host; a new helper answers the next one", { timeout: 60_000 }, async (t) => {
  const root = await tempRoot(t, "orvlet-plugin-db-timeout-");
  const file = pluginDatabasePath(join(root, "v1"), "slow@local");
  const helper = helperFor(t, { timeoutMs: 600, maxQueued: 1 });
  await exec(helper, file, "CREATE TABLE kept (x INTEGER)");
  await exec(helper, file, "INSERT INTO kept VALUES (7)");

  let ticks = 0;
  const ticker = setInterval(() => (ticks += 1), 20);
  // A failed assertion must not leave the interval holding the test file open.
  t.after(() => clearInterval(ticker));
  const started = Date.now();
  const endless = assert.rejects(
    exec(helper, file, "UPDATE kept SET x = (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c)"),
    { message: PLUGIN_DATABASE_TIMED_OUT },
  );
  const waiting = query(helper, file, "SELECT x FROM kept");
  await assert.rejects(query(helper, file, "SELECT 1 AS one"), { message: PLUGIN_DATABASE_BUSY }, "at most the configured queue waits");
  await endless;
  const elapsed = Date.now() - started;
  clearInterval(ticker);
  assert.ok(elapsed < 5_000, `stopped after ${elapsed} ms`);
  assert.ok(ticks >= 10, `the Host's event loop kept running (${ticks} ticks)`);
  assert.deepEqual((await waiting).rows, [{ x: 7 }], "the waiting statement ran in a new helper; the stopped write changed nothing");

  // Data stays through a stopped helper and a new one.
  helper.stop();
  const again = helperFor(t);
  assert.deepEqual((await query(again, file, "SELECT x FROM kept")).rows, [{ x: 7 }]);
});

interface FixturePlugin {
  id: string;
  name: string;
  rootPath: string;
  enabled: boolean;
  packageStatus: string;
  mcpServerNames: string[];
}

async function file(path: string, text: string) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
}

test("the Host runs statements only for a surface of an enabled plugin that declares database", { timeout: 60_000 }, async (t) => {
  const base = await tempRoot(t, "orvlet-plugin-db-host-");
  const storageRoot = join(base, "data", "plugin-storage", "v1");
  const plugins: FixturePlugin[] = [];
  const helper = helperFor(t);
  const service = createPluginManagementService({
    orvletAgentService: { listPlugins: async () => ({ plugins: [...plugins], nonPluginMcpServerNames: [] }) } as never,
    pluginStorageRootDir: () => storageRoot,
    userMcpServerNames: async () => [],
    pluginDatabaseHelper: helper,
  });
  const workspace = { workspacePath: join(base, "workspace") };
  await mkdir(workspace.workspacePath);
  const boardRoot = join(base, "plugins", "board");
  const otherRoot = join(base, "plugins", "other");
  plugins.push(
    { id: "board@local", name: "Board", rootPath: boardRoot, enabled: true, packageStatus: "installed", mcpServerNames: [] },
    { id: "other@local", name: "Other", rootPath: otherRoot, enabled: true, packageStatus: "installed", mcpServerNames: [] },
  );
  await file(join(boardRoot, "panels", "rows.html"), "<title>Rows</title>");
  await file(join(boardRoot, "panels", "rows.json"), JSON.stringify({ capabilities: ["database"] }));
  await file(join(boardRoot, "panels", "plain.html"), "<title>Plain</title>");
  await file(join(otherRoot, "panels", "rows.html"), "<title>Other rows</title>");
  await file(join(otherRoot, "panels", "rows.json"), JSON.stringify({ capabilities: ["storage", "database"] }));

  const listed = (await service.listPluginSurfaces!(workspace)).surfaces;
  assert.deepEqual(
    listed.map((surface) => [surface.pluginId, surface.id, surface.capabilities]),
    [
      ["board@local", "plain", ["storage"]],
      ["board@local", "rows", ["database"]],
      ["other@local", "rows", ["storage", "database"]],
    ],
  );

  const rows = { kind: "panel" as const, id: "rows" };
  const db = (pluginId: string, surface: { kind: "panel"; id: string }, request: unknown) =>
    service.pluginDatabase!({ ...workspace, pluginId, surface, request });
  await db("board@local", rows, { op: "exec", sql: "CREATE TABLE cards (title TEXT)" });
  await db("board@local", rows, { op: "exec", sql: "INSERT INTO cards VALUES (?)", params: ["Ship row 340"] });
  assert.deepEqual(await db("board@local", rows, { op: "query", sql: "SELECT title FROM cards" }), {
    columns: ["title"],
    rows: [{ title: "Ship row 340" }],
    truncated: false,
  });
  // The file is the plugin's own, under the Host's storage folder.
  assert.equal((await stat(pluginDatabasePath(storageRoot, "board@local"))).mode & 0o777, 0o600);

  // Another plugin has its own file: the board's table does not exist there.
  await assert.rejects(db("other@local", rows, { op: "query", sql: "SELECT title FROM cards" }), /no such table/u);

  // A surface without `database`, an unknown surface and a malformed surface are refused before any statement.
  await assert.rejects(db("board@local", { kind: "panel", id: "plain" }, { op: "query", sql: "SELECT 1" }), {
    message: PLUGIN_SURFACE_DATABASE_UNDECLARED,
  });
  await assert.rejects(db("board@local", { kind: "panel", id: "missing" }, { op: "query", sql: "SELECT 1" }), {
    message: PLUGIN_SURFACE_DATABASE_UNDECLARED,
  });
  await assert.rejects(
    service.pluginDatabase!({ ...workspace, pluginId: "board@local", surface: null as never, request: { op: "query", sql: "SELECT 1" } }),
    /Unknown plugin surface/u,
  );
  // A database-only surface has no storage.
  await assert.rejects(
    service.pluginStorage!({ ...workspace, pluginId: "board@local", surface: rows, request: { op: "get", key: "k" } }),
    { message: PLUGIN_SURFACE_STORAGE_UNDECLARED },
  );
  // Statement rule and request validation run in the Host.
  await assert.rejects(db("board@local", rows, { op: "exec", sql: "ATTACH 'x' AS y" }), { message: PLUGIN_DATABASE_STATEMENT_REFUSED });
  await assert.rejects(db("board@local", rows, { op: "query", sql: "SELECT 1", pluginId: "other@local" }));

  // A disabled plugin's surfaces get nothing; its data stays for when it is enabled again.
  plugins[0]!.enabled = false;
  await assert.rejects(db("board@local", rows, { op: "query", sql: "SELECT title FROM cards" }), /This plugin is not enabled\./u);
  plugins[0]!.enabled = true;
  assert.deepEqual((await db("board@local", rows, { op: "query", sql: "SELECT count(*) AS n FROM cards" })) as unknown, {
    columns: ["n"],
    rows: [{ n: 1 }],
    truncated: false,
  });

  // Without a storage folder the Host offers no database.
  const bare = createPluginManagementService({
    orvletAgentService: { listPlugins: async () => ({ plugins: [...plugins], nonPluginMcpServerNames: [] }) } as never,
    userMcpServerNames: async () => [],
    pluginDatabaseHelper: helper,
  });
  await assert.rejects(
    bare.pluginDatabase!({ ...workspace, pluginId: "board@local", surface: rows, request: { op: "query", sql: "SELECT 1" } }),
    /not available on this host/u,
  );
});

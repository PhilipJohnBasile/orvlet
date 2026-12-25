// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/read-archive-sqlite.test.ts
// Read of archives and SQLite databases (specs/document-reading.md "Archives and SQLite databases"):
// ZIP and tar/tar.gz listings (long names, PAX paths, folders, links, damaged files, the entry cap);
// SQLite summaries from a read-only parser (schema, rows, INTEGER PRIMARY KEY, NULL/real/blob/long
// text, interior and overflow pages, views, indexes, WITHOUT ROWID), the -wal note, a .db that is
// not SQLite, and that none of these reads enter the read-file state.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { deflateRawSync, gzipSync } from "node:zlib";
import {
  ARCHIVE_MAX_LISTED_ENTRIES,
  archiveKind,
  archiveListingText,
} from "../src/tool/handlers/read-archive.ts";
import { parseCreateTableColumns, sqliteSummaryText } from "../src/tool/handlers/read-sqlite.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";

function zip(files: Array<{ name: string; content?: string; unixMode?: number }>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const raw = Buffer.from(file.content ?? "", "utf8");
    const data = deflateRawSync(raw);
    const nameBytes = Buffer.from(file.name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(((file.unixMode ?? 0o100644) * 0x10000) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

function tarHeader(name: string, options: { size?: number; type?: string; link?: string; prefix?: string } = {}): Buffer {
  const header = Buffer.alloc(512);
  header.write(name.slice(0, 100), 0, "utf8");
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${(options.size ?? 0).toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write(options.type ?? "0", 156);
  if (options.link) header.write(options.link, 157);
  header.write("ustar\0", 257);
  header.write("00", 263);
  if (options.prefix) header.write(options.prefix, 345);
  header.write("        ", 148);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return header;
}

function tarData(content: string): Buffer {
  const data = Buffer.from(content, "utf8");
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(padded);
  return padded;
}

function tar(): Uint8Array {
  const longName = `deep/${"x".repeat(120)}.txt`;
  const pax = "30 path=pax/renamed-file.txt\n";
  return new Uint8Array(
    Buffer.concat([
      tarHeader("src/", { type: "5" }),
      tarHeader("main.ts", { size: 11, prefix: "src" }),
      tarData("hello world"),
      tarHeader("././@LongLink", { type: "L", size: longName.length }),
      tarData(longName),
      tarHeader("truncated-name", { size: 3 }),
      tarData("abc"),
      tarHeader("PaxHeader", { type: "x", size: Buffer.byteLength(pax) }),
      tarData(pax),
      tarHeader("short", { size: 1 }),
      tarData("z"),
      tarHeader("link-to-main", { type: "2", link: "src/main.ts" }),
      Buffer.alloc(1024),
    ]),
  );
}

test("archive kinds come from the extension", () => {
  assert.equal(archiveKind("/w/a.zip"), "zip");
  assert.equal(archiveKind("/w/lib.JAR"), "zip");
  assert.equal(archiveKind("/w/pkg.whl"), "zip");
  assert.equal(archiveKind("/w/a.tar"), "tar");
  assert.equal(archiveKind("/w/a.tar.gz"), "tar.gz");
  assert.equal(archiveKind("/w/a.tgz"), "tar.gz");
  assert.equal(archiveKind("/w/a.docx"), null);
  assert.equal(archiveKind("/w/a.gz"), null);
});

test("zip: entries with sizes, folders and symlinks", () => {
  const text = archiveListingText(
    zip([
      { name: "docs/", unixMode: 0o040755 },
      { name: "docs/readme.md", content: "# Title\n" },
      { name: "link", content: "docs/readme.md", unixMode: 0o120777 },
      { name: "big.txt", content: "a".repeat(12345) },
    ]),
    "zip",
  );
  assert.match(text, /^ZIP archive: 4 entries \(2 files, 1 folders listed, 12,353 bytes uncompressed\)\./u);
  assert.match(text, /\n\s+8 {2}docs\/readme\.md\n/u);
  assert.match(text, /\n\s+12,345 {2}big\.txt/u);
  assert.match(text, /\n\s+ {2}docs\/\n/u);
  assert.doesNotMatch(text, /# Title/u);
});

test("zip: the entry cap counts the rest; damaged and non-ZIP files are refused", () => {
  const many = Array.from({ length: ARCHIVE_MAX_LISTED_ENTRIES + 5 }, (_, index) => ({ name: `f${index}` }));
  const text = archiveListingText(zip(many), "zip");
  assert.match(text, /10,005 entries/u);
  assert.match(text, /5 more entries are not listed\./u);
  assert.throws(() => archiveListingText(new TextEncoder().encode("not a zip at all"), "zip"), /not a valid ZIP archive/u);
  const damaged = zip([{ name: "a.txt", content: "a" }]);
  const directoryOffset = damaged.length - 22 - 46 - 5;
  damaged[directoryOffset] = 0;
  assert.throws(() => archiveListingText(damaged, "zip"), /ZIP directory is damaged/u);
});

test("tar and tar.gz: ustar prefixes, GNU long names, PAX paths, folders and links", () => {
  for (const [bytes, kind] of [
    [tar(), "tar"],
    [new Uint8Array(gzipSync(tar())), "tar.gz"],
  ] as const) {
    const text = archiveListingText(bytes, kind);
    assert.match(text, /5 entries|6 entries/u);
    assert.match(text, /\n\s+ {2}src\/\n/u);
    assert.match(text, /\n\s+11 {2}src\/main\.ts\n/u);
    assert.match(text, new RegExp(`\\n\\s+3  deep/${"x".repeat(120)}\\.txt\\n`, "u"));
    assert.match(text, /\n\s+1 {2}pax\/renamed-file\.txt\n/u);
    assert.match(text, /link-to-main -> src\/main\.ts/u);
    assert.doesNotMatch(text, /hello world/u);
  }
  const broken = tar();
  broken[130] = 0x39; // corrupt the first header's size field, so its checksum no longer matches
  assert.throws(() => archiveListingText(broken, "tar"), /not a valid tar archive/u);
  assert.throws(() => archiveListingText(new TextEncoder().encode("plain text"), "tar.gz"), /not a valid gzip/u);
});

function withDatabase(setup: (db: DatabaseSync) => void, keepOpen = false): { path: string; dir: string; close: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-read-sqlite-"));
  const path = join(dir, "app.db");
  const db = new DatabaseSync(path);
  setup(db);
  if (!keepOpen) db.close();
  return { path, dir, close: () => (keepOpen ? db.close() : undefined) };
}

test("sqlite: schema, rows, INTEGER PRIMARY KEY, value kinds and other objects", () => {
  const { path, dir } = withDatabase((db) => {
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, score REAL, avatar BLOB, bio TEXT);
      CREATE INDEX users_name ON users(name);
      CREATE VIEW top_users AS SELECT name FROM users WHERE score > 1;
      CREATE TABLE tags (tag TEXT PRIMARY KEY, weight INTEGER UNIQUE) WITHOUT ROWID;
      CREATE TABLE "odd | name" ("first col" TEXT, n INTEGER);
    `);
    const insert = db.prepare("INSERT INTO users (id, name, score, avatar, bio) VALUES (?, ?, ?, ?, ?)");
    insert.run(7, "Ann", 2.5, new Uint8Array([1, 2, 3]), "line one\nline | two");
    insert.run(9, "Bo", null, null, "b".repeat(500));
    insert.run(-3, "Neg", -1e10, null, null);
    db.prepare("INSERT INTO tags VALUES (?, ?)").run("x", 1);
    db.prepare('INSERT INTO "odd | name" VALUES (?, ?)').run("v", 9007199254740993n);
  });
  try {
    const text = sqliteSummaryText(new Uint8Array(readFileSync(path)));
    assert.match(text, /^SQLite database: 3 tables, 2 indexes, 1 views, 0 triggers/u);
    assert.match(text, /## Table users \(3 rows\)/u);
    assert.match(text, /\| id \| name \| score \| avatar \| bio \|/u);
    assert.match(text, /\| -3 \| Neg \| -10000000000 \| NULL \| NULL \|/u);
    assert.match(text, /\| 7 \| Ann \| 2\.5 \| <blob 3 bytes> \| line one\\nline \\\| two \|/u);
    assert.match(text, new RegExp(`\\| 9 \\| Bo \\| NULL \\| NULL \\| ${"b".repeat(200)}… \\|`, "u"));
    assert.match(text, /## Table tags\nCREATE TABLE tags[^\n]*\n\nRows are not shown for a WITHOUT ROWID table\./u);
    assert.match(text, /## Table odd \\\| name \(1 row\)|## Table odd \| name \(1 row\)/u);
    assert.match(text, /\| first col \| n \|\n\| --- \| --- \|\n\| v \| 9007199254740993 \|/u);
    assert.match(text, /## Indexes, views and triggers\n[\s\S]*CREATE INDEX users_name ON users\(name\);/u);
    assert.match(text, /CREATE VIEW top_users/u);
    assert.match(text, /-- index sqlite_autoindex_tags_\d \(created automatically\)/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sqlite: large tables walk interior pages and overflow chains; rows are sampled", () => {
  const { path, dir } = withDatabase((db) => {
    db.exec("PRAGMA page_size = 1024; CREATE TABLE log (id INTEGER PRIMARY KEY, body TEXT);");
    db.exec("BEGIN");
    const insert = db.prepare("INSERT INTO log (body) VALUES (?)");
    for (let index = 0; index < 3000; index += 1) insert.run(`row ${index} ${"p".repeat(index % 7 === 0 ? 5000 : 20)}`);
    db.exec("COMMIT");
  });
  try {
    const text = sqliteSummaryText(new Uint8Array(readFileSync(path)));
    assert.match(text, /page size 1024/u);
    assert.match(text, /## Table log \(3,000 rows\)/u);
    assert.match(text, /\| 1 \| row 0 p{194}… \|/u);
    assert.match(text, /\| 20 \| row 19 p{20} \|/u);
    assert.match(text, /First 20 of 3,000 rows\./u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sqlite: CREATE TABLE column parsing", () => {
  assert.deepEqual(parseCreateTableColumns("CREATE TABLE t (a INTEGER PRIMARY KEY, [b c] TEXT, CONSTRAINT x UNIQUE (a))"), {
    columns: ["a", "b c"],
    rowidAlias: 0,
    withoutRowid: false,
  });
  assert.deepEqual(parseCreateTableColumns("CREATE TABLE t (a INT PRIMARY KEY, b DEFAULT (1,2)) WITHOUT ROWID"), {
    columns: ["a", "b"],
    withoutRowid: true,
  });
  assert.throws(() => sqliteSummaryText(new TextEncoder().encode("SQLite format 3\0".padEnd(100, "\0"))), /damaged/u);
});

function realFileSystemPort() {
  return {
    async readBinaryFile(request: { path: string; maxBytes?: number }) {
      const content = new Uint8Array(readFileSync(request.path));
      return { path: request.path, content, bytesRead: content.length, sizeBytes: content.length };
    },
    async stat(request: { path: string }) {
      const stat = statSync(request.path);
      return { path: request.path, kind: stat.isFile() ? "file" : "directory", sizeBytes: stat.size, mtimeMs: stat.mtimeMs };
    },
    async readTextFileRange() {
      throw Object.assign(new Error("Unsupported or binary text encoding"), { code: "binary" });
    },
  };
}

test("Read summarizes SQLite and archives without entering the read-file state; WAL is noted", async () => {
  const database = withDatabase((db) => {
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE a (x TEXT); INSERT INTO a VALUES ('before');");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO a VALUES ('pending');");
  }, true);
  const archivePath = join(database.dir, "bundle.zip");
  writeFileSync(archivePath, zip([{ name: "a.txt", content: "secret-ish" }]));
  const readFileState = new Map();
  const context = {
    toolCallId: "call-1",
    workingDirectory: database.dir,
    workspaceRoot: database.dir,
    readFileState,
    fileSystemPort: realFileSystemPort(),
  } as never;
  try {
    const output = (await readToolEntry.handler({ file_path: database.path }, context)) as { type: string; content: string };
    assert.equal(output.type, "text");
    assert.match(output.content, /Changes in the database's -wal file/u);
    assert.match(output.content, /## Table a \(1 row\)/u);
    assert.doesNotMatch(output.content, /pending/u);
    const modelText = String(readToolEntry.formatModelContent!(output as never));
    assert.match(modelText, /<system-reminder>Summary of app\.db \(SQLite database\)/u);
    assert.match(modelText, /Edit and Write cannot change this file/u);

    const listing = (await readToolEntry.handler({ file_path: archivePath }, context)) as { content: string };
    assert.match(listing.content, /ZIP archive: 1 entry/u);
    assert.doesNotMatch(listing.content, /secret-ish/u);
    assert.equal(readFileState.size, 0);

    // A .db file that is not SQLite falls through to the normal text read.
    const notSqlite = join(database.dir, "notes.db");
    writeFileSync(notSqlite, "just text");
    await assert.rejects(
      Promise.resolve().then(() => readToolEntry.handler({ file_path: notSqlite }, context)),
      (error: unknown) => !/SQLite/u.test(String((error as Error).message)),
    );
  } finally {
    database.close();
    rmSync(database.dir, { recursive: true, force: true });
  }
});

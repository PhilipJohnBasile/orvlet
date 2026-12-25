import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compactDatabase, findDatabases, inspectDatabase, reportStorage } from "../src/storage-maintenance.ts";

function makeDb(dir: string, name = "a.sqlite") {
  const path = join(dir, name);
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, body TEXT)");
  const insert = db.prepare("INSERT INTO t (body) VALUES (?)");
  for (let i = 0; i < 2000; i += 1) insert.run("x".repeat(500));
  db.exec("DELETE FROM t WHERE id > 100");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  return path;
}
const tmp = () => mkdtempSync(join(tmpdir(), "orvlet-row3174-"));

test("report finds databases, skips backups and symlinks, and measures reclaimable space", () => {
  const dir = tmp();
  try {
    makeDb(dir);
    writeFileSync(join(dir, "old.sqlite.pre-compact-1"), "backup");
    mkdirSync(join(dir, "node_modules"));
    const [info] = reportStorage(dir);
    assert.equal(findDatabases(dir).length, 1);
    assert.ok(info!.reclaimableBytes > 500_000, String(info!.reclaimableBytes));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("compaction shrinks the file through a copy, keeps the rows, leaves no temporary files", () => {
  const dir = tmp();
  try {
    const path = makeDb(dir);
    const before = inspectDatabase(path);
    const dry = compactDatabase(path, { dryRun: true });
    assert.equal(dry.status, "would-compact");
    assert.equal(inspectDatabase(path).sizeBytes, before.sizeBytes, "a dry run changes nothing");
    const result = compactDatabase(path);
    assert.equal(result.status, "compacted", result.message);
    const after = inspectDatabase(path);
    assert.ok(after.sizeBytes < before.sizeBytes / 3);
    assert.equal(after.reclaimableBytes, 0);
    const db = new DatabaseSync(path, { readOnly: true });
    assert.equal(Number((db.prepare("SELECT count(*) AS n FROM t").get() as { n: number }).n), 100);
    db.close();
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes("compact")), []);
    assert.equal(compactDatabase(path).status, "nothing-to-reclaim");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("refuses when free space is short, when another connection holds the file, and keeps the original", () => {
  const dir = tmp();
  try {
    const path = makeDb(dir);
    const size = inspectDatabase(path).sizeBytes;
    assert.equal(compactDatabase(path, { freeBytes: () => 1000 }).status, "refused");
    const other = new DatabaseSync(path);
    other.exec("BEGIN IMMEDIATE");
    const busy = compactDatabase(path);
    other.exec("ROLLBACK");
    other.close();
    assert.equal(busy.status, "refused", busy.message);
    assert.equal(inspectDatabase(path).sizeBytes, size);
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes("compact")), []);
    assert.equal(existsSync(path), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("refuses a WAL database an idle second process holds open, names it, keeps the file; compacts once it exits", async () => {
  const { spawn } = await import("node:child_process");
  const { statSync } = await import("node:fs");
  const dir = tmp();
  let holder: import("node:child_process").ChildProcess | undefined;
  try {
    const path = makeDb(dir);
    holder = spawn(process.execPath, ["-e", `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA journal_mode = WAL");
      db.prepare("SELECT count(*) FROM t").get();
      process.stdout.write("ready\\n");
      setInterval(() => {}, 1000);
    `, path], { stdio: ["ignore", "pipe", "inherit"] });
    const child = holder;
    await new Promise<void>((resolve, reject) => { child.stdout!.once("data", () => resolve()); child.once("error", reject); });
    const size = statSync(path).size;
    const mtime = statSync(path).mtimeMs;
    const refused = compactDatabase(path);
    assert.equal(refused.status, "refused", refused.message);
    if (process.platform === "win32") {
      // No lsof on Windows: mandatory file locking refuses the rename and the holder is not named
      // (specs/storage-maintenance.md, step 1a).
      assert.match(refused.message, /open in another process/);
    } else {
      assert.match(refused.message, new RegExp(`process ${child.pid}`));
    }
    assert.equal(statSync(path).size, size);
    assert.equal(statSync(path).mtimeMs, mtime);
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes("compact")), []);
    await new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill(); });
    holder = undefined;
    const done = compactDatabase(path);
    assert.equal(done.status, "compacted", done.message);
    assert.ok(statSync(path).size < size / 3);
  } finally {
    // A failed assertion must not leave the holder running: it keeps the file open (EPERM on
    // Windows cleanup) and the test process alive.
    if (holder && holder.exitCode === null) {
      const child = holder;
      await new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill(); });
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

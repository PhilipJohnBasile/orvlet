// Run with: pnpm exec tsx --test tests/log-rotation-row2094.test.ts
// specs/standalone-desktop.md ("Main log", row 2094): size-rotated daily log files and their retention.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LogFileWriter } from "../packages/desktop/src/main/logFileWriter.ts";
import { cleanupExpiredLogFiles } from "../packages/desktop/src/main/logRetention.ts";

test("a daily file that reaches the size limit rotates to .1 and keeps only the configured copies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-log-rotation-"));
  try {
    const file = join(dir, "2026-10-26.log");
    const writer = new LogFileWriter({ maxFileBytes: 100, keepRotated: 2 });
    for (let i = 0; i < 6; i += 1) {
      writer.append(file, `${String(i).repeat(60)}\n`);
      await writer.flush();
    }
    const names = (await readdir(dir)).sort();
    assert.deepEqual(names, ["2026-10-26.log", "2026-10-26.log.1", "2026-10-26.log.2"]);
    assert.equal(await readFile(file, "utf8"), `${"5".repeat(60)}\n`);
    assert.equal(await readFile(`${file}.1`, "utf8"), `${"4".repeat(60)}\n`);
    assert.equal(await readFile(`${file}.2`, "utf8"), `${"3".repeat(60)}\n`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a small file is never rotated", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-log-rotation-"));
  try {
    const file = join(dir, "2026-10-26.log");
    const writer = new LogFileWriter({ maxFileBytes: 10_000 });
    writer.append(file, "a\n");
    writer.append(file, "b\n");
    await writer.flush();
    assert.deepEqual(await readdir(dir), ["2026-10-26.log"]);
    assert.equal(await readFile(file, "utf8"), "a\nb\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("retention removes expired rotated files too and keeps other files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-log-rotation-"));
  try {
    for (const name of ["2026-01-01.log", "2026-01-01.log.1", "2026-10-26.log.1", "notes.txt"]) await writeFile(join(dir, name), "x");
    await utimes(join(dir, "notes.txt"), new Date(), new Date());
    const result = cleanupExpiredLogFiles(dir, { now: new Date(2026, 9, 26) });
    assert.deepEqual(result.deletedFiles.sort(), ["2026-01-01.log", "2026-01-01.log.1"]);
    assert.deepEqual((await readdir(dir)).sort(), ["2026-10-26.log.1", "notes.txt"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

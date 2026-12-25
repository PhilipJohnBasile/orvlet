// Run with: pnpm exec tsx --test tests/desktop-main-log-writer.test.ts
// Main's queued log writer (specs/standalone-desktop.md, "Main log").
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LogFileWriter } from "../packages/desktop/src/main/logFileWriter.ts";

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-main-log-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("lines land in order and byte-identical", async () => {
  await withTempDir(async (dir) => {
    const writer = new LogFileWriter();
    const file = join(dir, "logs", "2026-10-24.log");
    const lines = Array.from({ length: 500 }, (_, index) => `[ts] [info] [pid:1] [main] line ${index} ü\n`);
    for (const line of lines) writer.append(file, line);
    await writer.flush();
    assert.equal(await readFile(file, "utf8"), lines.join(""));
  });
});

test("batches lines queued during an append, and recreates a removed log directory", async () => {
  await withTempDir(async (dir) => {
    const appends: string[] = [];
    const writer = new LogFileWriter({ beforeAppend: (filePath) => appends.push(filePath) });
    const day1 = join(dir, "logs", "2026-10-24.log");
    const day2 = join(dir, "logs", "2026-10-25.log");
    // "a" starts the drain; "b" and "c" are queued while it is in flight and go out as one append.
    writer.append(day1, "a\n");
    writer.append(day1, "b\n");
    writer.append(day1, "c\n");
    await writer.flush();
    assert.equal(await readFile(day1, "utf8"), "a\nb\nc\n");
    await rm(join(dir, "logs"), { recursive: true, force: true });
    writer.append(day1, "d\n");
    await writer.flush();
    writer.append(day2, "e\n");
    await writer.flush();
    assert.equal(await readFile(day1, "utf8"), "d\n", "the line after the directory was removed is kept");
    assert.equal(await readFile(day2, "utf8"), "e\n");
    assert.deepEqual(appends, [day1, day1, day1, day2]);
  });
});

test("a failed append drops that batch only, and later lines still land", async () => {
  await withTempDir(async (dir) => {
    let fail = true;
    const writer = new LogFileWriter({
      beforeAppend: () => {
        if (fail) {
          fail = false;
          throw Object.assign(new Error("injected"), { code: "EIO" });
        }
      },
    });
    const file = join(dir, "2026-10-24.log");
    writer.append(file, "lost\n");
    await writer.flush();
    writer.append(file, "kept\n");
    await writer.flush();
    assert.equal(await readFile(file, "utf8"), "kept\n");
  });
});

test("flushSync writes everything still queued before returning", async () => {
  await withTempDir(async (dir) => {
    const writer = new LogFileWriter();
    const file = join(dir, "logs", "2026-10-24.log");
    const other = join(dir, "logs", "2026-10-25.log");
    writer.append(file, "first\n");
    await writer.flush();
    // Queue lines and flush synchronously before the asynchronous drain gets a turn.
    writer.append(file, "second\n");
    writer.append(other, "third\n");
    writer.flushSync();
    assert.equal(fs.readFileSync(file, "utf8"), "first\nsecond\n");
    assert.equal(fs.readFileSync(other, "utf8"), "third\n");
    await writer.flush();
    assert.equal(fs.readFileSync(file, "utf8"), "first\nsecond\n", "nothing is written twice");
  });
});

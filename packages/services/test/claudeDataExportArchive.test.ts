import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { packZip } from "../../../tests/mcp-bundle-test-helpers.js";
import { readClaudeDataExportArchive } from "../src/orvlet-agent/claudeDataExportArchive.js";

async function withArchive(run: (dir: string, path: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-claude-zip-"));
  try {
    await run(dir, join(dir, "export.zip"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("stored and deflated wrapped JSON is read without extraction or source mutation", async () => {
  await withArchive(async (dir, path) => {
    for (const store of [true, false]) {
      const bytes = packZip([
        { path: "export/conversations.json", data: ('[{"uuid":"' + String.fromCodePoint(0x96ea) + '"}]'), store },
        { path: "account.json", data: "private ignored account" },
      ]);
      await writeFile(path, bytes);
      const result = await readClaudeDataExportArchive(path);
      assert.deepEqual(result.value, [{ uuid: String.fromCodePoint(0x96ea) }]);
      assert.match(result.sha256, /^[a-f0-9]{64}$/u);
      assert.deepEqual(await readFile(path), bytes);
      assert.deepEqual(await readdir(dir), ["export.zip"]);
    }
  });
});

test("unsafe, ambiguous and corrupt ZIP forms are refused without extracting entries", async () => {
  await withArchive(async (dir, path) => {
    const valid = { path: "conversations.json", data: "[]" };
    const cases = [
      [valid, { path: "../escape", data: "x" }],
      [valid, { path: "__MACOSX/../escape", data: "x" }],
      [valid, { path: "link", mode: 0o120777, data: "/tmp" }],
      [valid, { ...valid, path: "wrapper/conversations.json" }],
      [{ ...valid, path: "a/b/conversations.json" }],
      [{ ...valid, corruptCrc: true }],
      [{ ...valid, data: Buffer.from([0xff, 0xfe]) }],
      [valid, { ...valid, path: "CONVERSATIONS.JSON" }],
    ];
    for (const entries of cases) {
      await writeFile(path, packZip(entries));
      await assert.rejects(readClaudeDataExportArchive(path));
    }
    const corrupt = packZip([valid]);
    corrupt.writeUInt16LE(0, 8); // Local compression differs from directory.
    await writeFile(path, corrupt);
    await assert.rejects(readClaudeDataExportArchive(path), /corrupt/u);
    const oversize = packZip([valid]);
    const directory = oversize.readUInt32LE(oversize.length - 6);
    oversize.writeUInt32LE(21 * 1024 * 1024, directory + 24);
    oversize.writeUInt32LE(21 * 1024 * 1024, 22);
    await writeFile(path, oversize);
    await assert.rejects(readClaudeDataExportArchive(path), /20 MiB/u);
    assert.deepEqual(await readdir(dir), ["export.zip"]);
  });
});

test(
  "a FIFO with no writer is rejected promptly before any blocking read",
  { timeout: 3000 },
  async () => {
    await withArchive(async (_dir, path) => {
      await promisify(execFile)("mkfifo", [path]);
      const start = performance.now();
      await assert.rejects(readClaudeDataExportArchive(path), /regular ZIP file/u);
      assert.ok(performance.now() - start < 1000);
    });
  },
);

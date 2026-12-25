// Run with: pnpm exec tsx --test packages/shared/test/archive-attachment-guard.row2503.test.ts
// Row 2503 (specs/archive-attachments.md): real zip files made with the system `zip` and Python's zipfile.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { assessArchive, describeArchiveForAttachment, listFolderForAttachment } from "../src/archive-attachment-guard.js";

const dir = mkdtempSync(join(tmpdir(), "orvlet-zipguard-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const zipOf = (name: string, files: Record<string, string | Buffer>): Buffer => {
  const root = join(dir, `${name}-src`);
  mkdirSync(root, { recursive: true });
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), body);
  }
  const out = join(dir, `${name}.zip`);
  execFileSync("zip", ["-qr", out, "."], { cwd: root });
  return readFileSync(out);
};

test("a normal archive is listed with sizes", () => {
  const result = assessArchive(zipOf("ok", { "a.txt": "hello", "sub/b.md": "# b" }));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.match(result.listing, /file a\.txt \(5 bytes\)/u);
    assert.match(result.listing, /sub\/b\.md/u);
  }
});

test("a highly compressible entry is refused as a bomb", () => {
  const result = assessArchive(zipOf("bomb", { "zeros.bin": Buffer.alloc(50 * 1024 * 1024) }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /archive bomb/u);
});

test("an archive inside the archive is refused", () => {
  const inner = zipOf("inner", { "x.txt": "x" });
  const result = assessArchive(zipOf("nested", { "inner.zip": inner }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /nested archives are not opened/u);
});

test("a path that escapes the folder is refused", () => {
  const out = join(dir, "escape.zip");
  execFileSync("python3", ["-I", "-c", "import zipfile,sys;z=zipfile.ZipFile(sys.argv[1],'w');z.writestr('../evil.txt','x');z.close()", out]);
  const result = assessArchive(readFileSync(out));
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /outside the archive folder/u);
});

test("a non-zip file and the entry-count cap are refused", () => {
  assert.equal(assessArchive(Buffer.from("not a zip")).ok, false);
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}.txt`, "x"]));
  const result = assessArchive(zipOf("many", many), { maxEntries: 10, maxTotalUncompressedBytes: 1 << 20, maxCompressionRatio: 200, maxListedEntries: 5 });
  assert.equal(result.ok, false);
});

test("a zip becomes one listing attachment with its name, entry count and sizes", () => {
  const result = assessArchive(zipOf("listing", { "a.txt": "hello", "sub/b.md": "# b" }));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const text = describeArchiveForAttachment("listing.zip", result.entries, result.listing, result.totalUncompressedBytes);
  assert.match(text, /^Zip archive listing\.zip \(3 entries, 8 bytes\):\n/u);
  assert.match(text, /file a\.txt \(5 bytes\)/u);
  assert.match(text, /file sub\/b\.md \(3 bytes\)/u);
});

test("a folder is listed as one attachment in a stable order, and oversize folders are refused", () => {
  const listed = listFolderForAttachment("project", [
    { path: "project/b.txt", sizeBytes: 5 },
    { path: "project/a/c.txt", sizeBytes: 7 },
  ]);
  assert.equal(listed.ok, true);
  if (!listed.ok) return;
  assert.equal(listed.entryCount, 2);
  assert.equal(listed.totalBytes, 12);
  assert.match(listed.listing, /^Folder project \(2 files, 12 bytes\):/u);
  assert.ok(listed.listing.indexOf("project/a/c.txt") < listed.listing.indexOf("project/b.txt"));

  const empty = listFolderForAttachment("empty", []);
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.match(empty.reason, /is empty/u);

  const tooMany = listFolderForAttachment(
    "big",
    Array.from({ length: 11 }, (_, index) => ({ path: `big/${index}.txt`, sizeBytes: 1 })),
    { maxEntries: 10, maxTotalUncompressedBytes: 1 << 20, maxCompressionRatio: 200, maxListedEntries: 5 },
  );
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) assert.match(tooMany.reason, /limit is 10/u);

  const tooLarge = listFolderForAttachment("huge", [{ path: "huge/a.bin", sizeBytes: (1 << 20) + 1 }], {
    maxEntries: 10,
    maxTotalUncompressedBytes: 1 << 20,
    maxCompressionRatio: 200,
    maxListedEntries: 5,
  });
  assert.equal(tooLarge.ok, false);
  if (!tooLarge.ok) assert.match(tooLarge.reason, /more than 1 MB/u);
});

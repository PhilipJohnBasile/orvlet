import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FONT_DOWNLOADS } from "../src/main/fontDownloads.js";
import { LocalFontStore, validateFontFile } from "../src/main/localFontLibrary.js";

const sample = await readFile(
  new URL("../../ui/src/assets/fonts/jetbrains-mono-latin-wght-normal.woff2", import.meta.url),
);

test("explicit install verifies the exact bytes and survives a restart without network access", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-fonts-"));
  const directory = join(home, ".orvlet", "fonts");
  t.after(() => rm(home, { recursive: true, force: true }));
  const id = "commit-mono";
  const pinned = FONT_DOWNLOADS[id];
  t.after(() => {
    FONT_DOWNLOADS[id] = pinned;
  });
  FONT_DOWNLOADS[id] = {
    ...pinned,
    bytes: sample.length,
    sha256: createHash("sha256").update(sample).digest("hex"),
  };
  let calls = 0;
  let next = Buffer.alloc(sample.length);
  const store = new LocalFontStore(directory, async (url, options) => {
    ++calls;
    assert.equal(url, pinned.url);
    assert.equal(options?.redirect, "error");
    assert.ok(options?.signal);
    return new Response(new Uint8Array(next));
  });
  assert.deepEqual(await store.list(), []);
  assert.equal(calls, 0);
  await assert.rejects(store.install(id), /did not match/);
  assert.deepEqual(await store.list(), []);
  next = Buffer.concat([sample, Buffer.of(0)]);
  await assert.rejects(store.install(id), /did not match/);
  next = sample;
  assert.deepEqual(await Promise.all([store.install(id), store.install(id)]), [true, false]);
  assert.equal(calls, 3);

  const restart = new LocalFontStore(directory, async () => {
    throw new Error("Offline");
  });
  assert.equal((await restart.list())[0].id, id);
  assert.deepEqual(await restart.read(id), sample);
  assert.equal(await restart.remove(id), true);
  assert.equal(await restart.read(id), null);
  assert.equal(await restart.remove(id), false);
});

test("import stages bounded bytes, deduplicates by content, and removes only the managed copy", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-font-import-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const original = join(home, "Local--Font.WOFF2");
  const directory = join(home, ".orvlet", "fonts");
  const store = new LocalFontStore(directory);
  await writeFile(original, sample);
  const preview = await store.prepareImport(original);
  assert.deepEqual(await store.list(), []);
  assert.equal(await store.importFont(preview), true);
  assert.equal(await store.importFont(preview), false);
  assert.equal((await store.list())[0].name, "Local--Font");
  assert.deepEqual(await store.read(preview.id), sample);
  await store.remove(preview.id);
  assert.deepEqual(await readFile(original), sample);
  const alias = join(home, "linked.woff2");
  await symlink(original, alias);
  await assert.rejects(store.prepareImport(alias));
  await writeFile(original, sample.subarray(0, 60));
  await assert.rejects(store.prepareImport(original), /damaged/);
  assert.deepEqual(await store.list(), []);
});

test("single-face SFNT headers are format-specific and reject an out-of-bounds table", () => {
  const data = Buffer.alloc(40);
  data.writeUInt32BE(0x00010000);
  data.writeUInt16BE(1, 4);
  data.write("head", 12);
  data.writeUInt32BE(28, 20);
  data.writeUInt32BE(12, 24);
  assert.doesNotThrow(() => validateFontFile(data, ".ttf"));
  assert.throws(() => validateFontFile(data, ".otf"), /damaged/);
  data.write("OTTO", 0);
  assert.doesNotThrow(() => validateFontFile(data, ".otf"));
  data.writeUInt32BE(13, 24);
  assert.throws(() => validateFontFile(data, ".otf"), /damaged/);
});

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// CPU unit tests for rows #3293 (Part 2: extended local file previews) and #3299 (markdown-chunks).

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { deflateRawSync, gzipSync } from "node:zlib";
import {
  LARGE_MARKDOWN_CHUNK_MAX_CHARS,
  splitMarkdown,
  withMarkdownDefinitions,
} from "../src/markdown-chunks.js";
import {
  archiveEntryImageMimeType,
  getExtendedFilePreviewKind,
  inspectArchivePreview,
  parseEpubPreview,
  parseFontPreview,
  parseOpenDocumentPreview,
  parseRtfPreview,
  parseTiffPreview,
} from "../src/extended-preview/index.js";
import {
  inspectSqliteDatabase,
  readSqliteTablePage,
} from "../src/sqlite-readonly-reader.js";

/** Builds a valid ZIP buffer with stored or deflated entries (pure helper for tests). */
function buildZip(
  files: ReadonlyArray<{ name: string; data: Uint8Array; deflate?: boolean; encrypted?: boolean }>,
): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  const enc = new TextEncoder();

  for (const file of files) {
    const nameBytes = enc.encode(file.name);
    const payload = file.deflate ? new Uint8Array(deflateRawSync(file.data)) : file.data;
    const method = file.deflate ? 8 : 0;
    const flags = file.encrypted ? 1 : 0;

    const local = new Uint8Array(30 + nameBytes.length + payload.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, file.data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(payload, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, payload.length, true);
    cv.setUint32(24, file.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const centralSize = centralParts.reduce((sum, p) => sum + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + centralSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

/** Builds a valid USTAR TAR archive for CPU testing. */
function buildTar(files: ReadonlyArray<{ name: string; data: Uint8Array }>): Uint8Array {
  const blocks: Uint8Array[] = [];
  const enc = new TextEncoder();
  for (const file of files) {
    const header = new Uint8Array(512);
    header.set(enc.encode(file.name).subarray(0, 100), 0);
    header.set(enc.encode("0000644\0"), 100);
    header.set(enc.encode("0000000\0"), 108);
    header.set(enc.encode("0000000\0"), 116);
    header.set(enc.encode(`${file.data.length.toString(8).padStart(11, "0")}\0`), 124);
    header.set(enc.encode("14500000000\0"), 136);
    header.fill(32, 148, 156);
    header[156] = "0".charCodeAt(0);
    header.set(enc.encode("ustar\0"), 257);
    header.set(enc.encode("00"), 263);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i]!;
    header.set(enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
    blocks.push(header);
    const paddedLen = Math.ceil(file.data.length / 512) * 512;
    const body = new Uint8Array(paddedLen);
    body.set(file.data, 0);
    blocks.push(body);
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((s, b) => s + b.length, 0));
  let pos = 0;
  for (const b of blocks) {
    out.set(b, pos);
    pos += b.length;
  }
  return out;
}

/** Builds a valid 2-IFD little-endian TIFF: IFD0 = 2x1 WhiteIsZero+Alpha + EXIF, IFD1 = 2x1 PackBits RGB. */
function buildMultiIfdTiff(): Uint8Array {
  const buf = new Uint8Array(1024);
  const view = new DataView(buf.buffer);
  view.setUint16(0, 0x4949, false); // II
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true); // IFD0 offset

  const writeEntry = (off: number, tag: number, type: number, count: number, value: number) => {
    view.setUint16(off, tag, true);
    view.setUint16(off + 2, type, true);
    view.setUint32(off + 4, count, true);
    if (type === 3 && count === 1) view.setUint16(off + 8, value, true);
    else view.setUint32(off + 8, value, true);
  };

  // IFD0: 9 tags at offset 8 -> ends at 8 + 2 + 9*12 + 4 = 122
  const ifd0 = 8;
  const ifd0Strip = 200;
  const makeStrOff = 220;
  const exifIfdOff = 240;
  const ifd1Off = 320;
  const ifd1Strip = 500;
  const bitsRgbOff = 520;

  view.setUint16(ifd0, 9, true);
  writeEntry(ifd0 + 2, 256, 4, 1, 2); // Width = 2
  writeEntry(ifd0 + 2 + 1 * 12, 257, 4, 1, 1); // Height = 1
  writeEntry(ifd0 + 2 + 2 * 12, 258, 3, 1, 8); // BitsPerSample = 8
  writeEntry(ifd0 + 2 + 3 * 12, 259, 3, 1, 1); // Compression = Uncompressed
  writeEntry(ifd0 + 2 + 4 * 12, 262, 3, 1, 0); // Photometric = WhiteIsZero
  writeEntry(ifd0 + 2 + 5 * 12, 271, 2, 7, makeStrOff); // Make = "Orvlet\0"
  writeEntry(ifd0 + 2 + 6 * 12, 273, 4, 1, ifd0Strip); // StripOffsets
  writeEntry(ifd0 + 2 + 7 * 12, 277, 3, 1, 2); // SamplesPerPixel = 2 (Gray + Alpha)
  writeEntry(ifd0 + 2 + 8 * 12, 279, 4, 1, 4); // StripByteCounts = 4
  // Link to IFD1
  view.setUint32(ifd0 + 2 + 9 * 12, ifd1Off, true);
  // IFD0 pixel data: pixel0 gray=0 (white in WhiteIsZero -> 255), alpha=128; pixel1 gray=255 (black -> 0), alpha=255
  buf.set([0, 128, 255, 255], ifd0Strip);
  buf.set(new TextEncoder().encode("Orvlet\0"), makeStrOff);

  // Also test EXIF sub-IFD on IFD1 (10 tags)
  view.setUint16(ifd1Off, 9, true);
  writeEntry(ifd1Off + 2, 256, 4, 1, 2); // Width = 2
  writeEntry(ifd1Off + 2 + 1 * 12, 257, 4, 1, 1); // Height = 1
  writeEntry(ifd1Off + 2 + 2 * 12, 258, 3, 3, bitsRgbOff); // BitsPerSample = [8,8,8]
  writeEntry(ifd1Off + 2 + 3 * 12, 259, 3, 1, 32773); // PackBits
  writeEntry(ifd1Off + 2 + 4 * 12, 262, 3, 1, 2); // RGB
  writeEntry(ifd1Off + 2 + 5 * 12, 273, 4, 1, ifd1Strip); // StripOffsets
  writeEntry(ifd1Off + 2 + 6 * 12, 277, 3, 1, 3); // SamplesPerPixel = 3
  writeEntry(ifd1Off + 2 + 7 * 12, 279, 4, 1, 7); // StripByteCounts = 7 (1 literal header + 6 bytes)
  writeEntry(ifd1Off + 2 + 8 * 12, 0x8769, 4, 1, exifIfdOff); // ExifIFD
  view.setUint32(ifd1Off + 2 + 9 * 12, 0, true); // End of IFD chain
  view.setUint16(bitsRgbOff, 8, true);
  view.setUint16(bitsRgbOff + 2, 8, true);
  view.setUint16(bitsRgbOff + 4, 8, true);
  // PackBits: 5 means 6 literal bytes follow: (10,20,30), (40,50,60)
  buf.set([5, 10, 20, 30, 40, 50, 60], ifd1Strip);

  // EXIF Sub-IFD with ISO = 400
  view.setUint16(exifIfdOff, 1, true);
  writeEntry(exifIfdOff + 2, 0x8827, 3, 1, 400);
  return buf;
}

/** Builds a minimal valid TrueType SFNT buffer with name & maxp tables. */
function buildMinimalTtf(family: string, glyphCount: number): Uint8Array {
  const familyBytes = new TextEncoder().encode(family);
  const nameTableLen = 6 + 12 + familyBytes.length;
  const maxpOffset = 12 + 2 * 16;
  const nameOffset = maxpOffset + 6;
  const out = new Uint8Array(nameOffset + nameTableLen);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x00010000, false); // TrueType magic
  v.setUint16(4, 2, false); // 2 tables

  // Table 0: maxp
  out.set(new TextEncoder().encode("maxp"), 12);
  v.setUint32(12 + 8, maxpOffset, false);
  v.setUint32(12 + 12, 6, false);
  // Table 1: name
  out.set(new TextEncoder().encode("name"), 28);
  v.setUint32(28 + 8, nameOffset, false);
  v.setUint32(28 + 12, nameTableLen, false);

  // maxp payload
  v.setUint32(maxpOffset, 0x00010000, false);
  v.setUint16(maxpOffset + 4, glyphCount, false);

  // name table (platform 1 = Mac Roman, nameId 1 = Family)
  v.setUint16(nameOffset, 0, false);
  v.setUint16(nameOffset + 2, 1, false);
  v.setUint16(nameOffset + 4, 18, false);
  v.setUint16(nameOffset + 6, 1, false); // platformId
  v.setUint16(nameOffset + 12, 1, false); // nameId = Family
  v.setUint16(nameOffset + 14, familyBytes.length, false);
  v.setUint16(nameOffset + 16, 0, false);
  out.set(familyBytes, nameOffset + 18);
  return out;
}

test("splitMarkdown preserves frontmatter, fences, wrappers, exact offsets, and shared link definitions", () => {
  const doc = [
    "---",
    "title: Architecture Notes",
    "---",
    "",
    "# Section One",
    "",
    "Read [the guide][guide] and check this fence:",
    "",
    "```ts",
    "# Not a heading inside a fence",
    "const x = 1;",
    "```",
    "",
    "<details>",
    "<summary>Wrapped</summary>",
    "",
    "# Heading inside details stays attached",
    "</details>",
    "",
    "## Section Two",
    "",
    "- [ ] Verify chunk offset",
    "",
    "[guide]: https://example.com/guide",
    "[^fn1]: Footnote must stay local",
  ].join("\n");

  const split = splitMarkdown(doc, 80);
  assert.ok(split.chunks.length >= 2, "expected multiple chunks");
  assert.equal(
    split.chunks.map((c) => c.text).join("\n"),
    doc,
    "joining chunks reproduces the document byte for byte",
  );
  for (const chunk of split.chunks) {
    assert.equal(
      doc.slice(chunk.startOffset, chunk.startOffset + chunk.text.length),
      chunk.text,
      "each chunk's startOffset points to its exact substring",
    );
  }
  assert.ok(split.chunks[0]!.text.startsWith("---\ntitle: Architecture Notes\n---"));
  assert.ok(split.chunks.some((c) => c.text.includes("```ts") && c.text.includes("const x = 1;\n```")));
  assert.ok(split.chunks.some((c) => c.text.includes("<details>") && c.text.includes("</details>")));
  assert.equal(split.definitions, "[guide]: https://example.com/guide");
  assert.ok(withMarkdownDefinitions(split.chunks[0]!.text, split.definitions).includes("[guide]: https://example.com/guide"));

  // Single oversized fence block stays indivisible and exceeds LARGE_MARKDOWN_CHUNK_MAX_CHARS.
  const hugeFence = `\`\`\`txt\n${"a".repeat(LARGE_MARKDOWN_CHUNK_MAX_CHARS + 512)}\n\`\`\``;
  const hugeSplit = splitMarkdown(hugeFence, 1024);
  assert.equal(hugeSplit.chunks.length, 1);
  assert.ok(hugeSplit.chunks[0]!.text.length > LARGE_MARKDOWN_CHUNK_MAX_CHARS);
});

test("extended file preview path classifier covers OpenDocument, RTF, EPUB, TIFF, fonts, archives, and SQLite", () => {
  assert.equal(getExtendedFilePreviewKind("/a/doc.odt"), "odt");
  assert.equal(getExtendedFilePreviewKind("/a/sheet.ODS"), "ods");
  assert.equal(getExtendedFilePreviewKind("/a/slides.odp"), "odp");
  assert.equal(getExtendedFilePreviewKind("/a/note.rtf"), "rtf");
  assert.equal(getExtendedFilePreviewKind("/a/book.epub"), "epub");
  assert.equal(getExtendedFilePreviewKind("/a/scan.tiff"), "tiff");
  assert.equal(getExtendedFilePreviewKind("/a/scan.tif"), "tiff");
  assert.equal(getExtendedFilePreviewKind("/a/Inter.woff2"), "font");
  assert.equal(getExtendedFilePreviewKind("/a/bundle.tar.gz"), "archive");
  assert.equal(getExtendedFilePreviewKind("/a/app.jar"), "archive");
  assert.equal(getExtendedFilePreviewKind("/a/store.sqlite3"), "sqlite");
  assert.equal(getExtendedFilePreviewKind("/a/data.db"), "sqlite");
  assert.equal(getExtendedFilePreviewKind("/a/main.ts"), null);
  assert.equal(archiveEntryImageMimeType("images/pic.PNG"), "image/png");
  assert.equal(archiveEntryImageMimeType("notes.txt"), null);
});

test("OpenDocument (.odt, .ods, .odp), RTF, and EPUB parsers produce sanitized bounded output", async () => {
  const enc = new TextEncoder();

  // .odt
  const odtZip = buildZip([
    {
      name: "content.xml",
      data: enc.encode(
        `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"><office:body><office:text><text:h>Report</text:h><text:p>Hello<office:annotation>secret note</office:annotation> &lt;world&gt;</text:p><table:table><table:table-row><table:table-cell table:number-columns-spanned="2"><text:p>Merged</text:p></table:table-cell><table:covered-table-cell/></table:table-row></table:table></office:text></office:body></office:document-content>`,
      ),
      deflate: true,
    },
  ]);
  const odt = await parseOpenDocumentPreview(odtZip, "odt");
  assert.equal(odt.kind, "document");
  assert.match(odt.pages[0]!.html, /<h2>Report<\/h2>/u);
  assert.match(odt.pages[0]!.html, /Hello &lt;world&gt;/u);
  assert.doesNotMatch(odt.pages[0]!.html, /secret note/u);
  assert.match(odt.pages[0]!.html, /<td colspan="2"><p>Merged<\/p><\/td>/u);

  // .ods with repeated columns & covered cell
  const odsZip = buildZip([
    {
      name: "content.xml",
      data: enc.encode(
        `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"><office:body><office:spreadsheet><table:table table:name="Budget"><table:table-row><table:table-cell table:number-columns-repeated="2"><text:p>Q1</text:p></table:table-cell><table:table-cell office:value="42"/></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`,
      ),
    },
  ]);
  const ods = await parseOpenDocumentPreview(odsZip, "ods");
  assert.equal(ods.kind, "spreadsheet");
  assert.equal(ods.sheets[0]!.name, "Budget");
  assert.deepEqual(ods.sheets[0]!.rows, [["Q1", "Q1", "42"]]);

  // .odp with slide notes
  const odpZip = buildZip([
    {
      name: "content.xml",
      data: enc.encode(
        `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"><office:body><office:presentation><draw:page draw:name="Intro"><text:p>Slide One</text:p><presentation:notes><text:p>Speak slowly</text:p></presentation:notes></draw:page></office:presentation></office:body></office:document-content>`,
      ),
    },
  ]);
  const odp = await parseOpenDocumentPreview(odpZip, "odp");
  assert.equal(odp.kind, "document");
  assert.equal(odp.navigation, "slide");
  assert.match(odp.pages[0]!.html, /Slide One/u);
  assert.match(odp.pages[0]!.html, /Speak slowly/u);

  // .rtf with bold, Unicode escape, skipped fonttbl & hidden text, and pagination
  const rtfBytes = enc.encode(
    `{\\rtf1\\ansi\\ansicpg1252{\\fonttbl{\\f0 Arial;}}\\b Bold\\b0 \\u9731?{\\v hidden}\\page Page 2}`,
  );
  const rtf = parseRtfPreview(rtfBytes);
  assert.equal(rtf.kind, "document");
  assert.equal(rtf.pages.length, 2);
  assert.match(rtf.pages[0]!.html, /<strong>Bold<\/strong>/u);
  assert.ok(rtf.pages[0]!.html.includes("☃"));
  assert.doesNotMatch(rtf.pages[0]!.html, /Arial|hidden/u);
  assert.match(rtf.pages[1]!.html, /Page 2/u);

  // .epub with percent-encoded path & script stripping
  const epubZip = buildZip([
    {
      name: "META-INF/container.xml",
      data: enc.encode(
        `<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>`,
      ),
    },
    {
      name: "OEBPS/content.opf",
      data: enc.encode(
        `<package xmlns="http://www.idpf.org/2007/opf"><manifest><item id="c1" href="chap%201.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`,
      ),
    },
    {
      name: "OEBPS/chap 1.xhtml",
      data: enc.encode(
        `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd"><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter One</title><script>alert(1)</script></head><body><h1>Chapter One</h1><p>Safe text</p><script>evil()</script></body></html>`,
      ),
    },
  ]);
  const epub = await parseEpubPreview(epubZip);
  assert.equal(epub.kind, "document");
  assert.equal(epub.navigation, "chapter");
  assert.equal(epub.pages[0]!.title, "Chapter One");
  assert.match(epub.pages[0]!.html, /Safe text/u);
  assert.doesNotMatch(epub.pages[0]!.html, /alert|evil|<script/u);
});

test("multi-IFD TIFF decoder preserves WhiteIsZero alpha, reads EXIF, and decodes PackBits RGB", async () => {
  const tiff = await parseTiffPreview(buildMultiIfdTiff());
  assert.equal(tiff.pages.length, 2);

  // IFD 0: WhiteIsZero (0 -> 255 white, 255 -> 0 black) with alpha NOT inverted!
  const p0 = tiff.pages[0]!;
  assert.equal(p0.width, 2);
  assert.equal(p0.height, 1);
  assert.equal(p0.exif.Make, "Orvlet");
  assert.deepEqual([...p0.rgba], [255, 255, 255, 128, 0, 0, 0, 255]);

  // IFD 1: PackBits RGB + EXIF sub-IFD ISO
  const p1 = tiff.pages[1]!;
  assert.equal(p1.exif.ISO, "400");
  assert.deepEqual([...p1.rgba], [10, 20, 30, 255, 40, 50, 60, 255]);
});

test("font validator extracts SFNT family and glyph count and rejects invalid headers", () => {
  const ttf = buildMinimalTtf("Orvlet Sans", 512);
  const meta = parseFontPreview(ttf, "OrvletSans.ttf");
  assert.equal(meta.format, "ttf");
  assert.equal(meta.familyName, "Orvlet Sans");
  assert.equal(meta.glyphCount, 512);
  assert.throws(() => parseFontPreview(new Uint8Array(32), "bad.ttf"), /not a recognized/u);
});

test("the expanded ZIP budget is shared across entries and includes the last byte", async () => {
  const data = Buffer.alloc(5 * 1024 * 1024);
  // A compact but ordinary compression ratio. No individual entry hits the separate 8 MiB cap.
  for (let i = 0; i < data.length; i += 64) data.writeUInt32LE(i, i);
  const files = Array.from({ length: 5 }, (_, i) => ({ name: i + ".bin", data, deflate: true }));
  const atLimit = await inspectArchivePreview(buildZip(files), "limit.zip");
  assert.equal(atLimit.entries.length, 5);
  assert.equal((await atLimit.readEntry("4.bin")).length, data.length);
  const tooLarge = buildZip([...files, { name: "last.bin", data: Uint8Array.of(1) }]);
  await assert.rejects(inspectArchivePreview(tooLarge, "over.zip"), /expanded size exceeds/u);
});

test("stored and deflated ZIP payload lengths must match even when the directory says zero", async () => {
  for (const deflate of [false, true]) {
    const zip = buildZip([{ name: "entry.txt", data: new TextEncoder().encode("nonempty"), deflate }]);
    const view = new DataView(zip.buffer);
    const directory = view.getUint32(zip.length - 6, true);
    view.setUint32(directory + 24, 0, true);
    const read = async () => (await inspectArchivePreview(zip, "invalid.zip")).readEntry("entry.txt");
    await assert.rejects(read(), /uncompressed size mismatch/u);
    const empty = await inspectArchivePreview(buildZip([{ name: "zero.txt", data: new Uint8Array(), deflate }]), "zero.zip");
    assert.equal((await empty.readEntry("zero.txt")).length, 0);
  }
});

test("archive inspector reads ZIP, TAR, and TGZ entries and blocks encrypted ZIPs", async () => {
  const enc = new TextEncoder();
  const zip = buildZip([
    { name: "src/hello.txt", data: enc.encode("hello from zip"), deflate: true },
  ]);
  const zipBundle = await inspectArchivePreview(zip, "bundle.zip");
  assert.equal(zipBundle.format, "zip");
  assert.equal(zipBundle.entries.length, 1);
  const entryBytes = await zipBundle.readEntry("src/hello.txt");
  assert.equal(new TextDecoder().decode(entryBytes), "hello from zip");

  const encryptedZip = buildZip([
    { name: "secret.txt", data: enc.encode("nope"), encrypted: true },
  ]);
  await assert.rejects(() => inspectArchivePreview(encryptedZip, "secret.zip"), /Encrypted ZIP/u);

  const tgz = new Uint8Array(gzipSync(buildTar([{ name: "docs/readme.md", data: enc.encode("# Hi") }])));
  const tgzBundle = await inspectArchivePreview(tgz, "release.tar.gz");
  assert.equal(tgzBundle.format, "tar");
  const readme = await tgzBundle.readEntry("docs/readme.md");
  assert.equal(new TextDecoder().decode(readme), "# Hi");
});

test("read-only SQLite B-tree reader inspects real SQLite 3 database with overflow, blobs, and pagination", () => {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-sqlite-preview-"));
  try {
    const dbPath = join(dir, "sample.sqlite3");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT,
        score REAL,
        payload BLOB,
        notes TEXT
      );
      CREATE VIRTUAL TABLE search_idx USING fts5(title);
    `);
    const insert = db.prepare("INSERT INTO items (title, score, payload, notes) VALUES (?, ?, ?, ?)");
    const longNote = "Z".repeat(5000); // forces SQLite overflow pages!
    for (let i = 1; i <= 55; i += 1) {
      insert.run(
        `item-${i}`,
        i === 1 ? 3.5 : null,
        i === 1 ? new Uint8Array([1, 2, 3, 4]) : null,
        i === 1 ? longNote : `note-${i}`,
      );
    }
    db.close();

    const bytes = new Uint8Array(readFileSync(dbPath));
    const inspected = inspectSqliteDatabase(bytes);
    assert.deepEqual(
      inspected.tables.map((t) => t.name),
      ["items"],
      "excludes sqlite_sequence and FTS5 virtual tables",
    );
    assert.equal(inspected.tables[0]!.rowCount, 55);
    assert.deepEqual(inspected.tables[0]!.columns, ["id", "title", "score", "payload", "notes"]);

    const page0 = readSqliteTablePage(bytes, inspected, "items", 0, 50);
    assert.equal(page0.rows.length, 50);
    assert.equal(page0.rows[0]![0], "1");
    assert.equal(page0.rows[0]![1], "item-1");
    assert.equal(page0.rows[0]![2], "3.5");
    assert.equal(page0.rows[0]![3], "[blob: 4 bytes]");
    assert.equal(page0.rows[0]![4]!.length, 1025, "long overflow text truncated cleanly to 1024 + ellipsis");
    assert.equal(page0.rows[1]![2], "NULL");

    const page1 = readSqliteTablePage(bytes, inspected, "items", 1, 50);
    assert.equal(page1.rows.length, 5);
    assert.equal(page1.rows[4]![0], "55");
    assert.equal(page1.rows[4]![1], "item-55");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

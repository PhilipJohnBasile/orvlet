// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import { appendTextPage, emptyTextIndex, indexTextPage, initialTextIndex, MAX_DISPLAY_LINES,
  PREVIEW_RANGE_BYTES, readTextLine, type TextIndex } from "../src/lib/largeTextIndex.js";
import { streamTextPreview } from "../src/lib/largeTextStream.js";

function verify(index: TextIndex, raw: string) {
  const expected = raw ? raw.replace(/\r?\n$/u, "").split(/\r\n|\r|\n/u) : [];
  assert.equal(index.pages.map((p) => p.text).join(""), raw);
  assert.equal(index.lineCount, expected.length);
  for (let i = 0; i < expected.length; i++) assert.equal(readTextLine(index, i), expected[i]);
  assert.equal(readTextLine(index, index.lineCount), "");
}

test("streamed CR, LF and CRLF match full-text line splitting at every boundary", () => {
  for (const raw of ["", "\n", "a\r", "a\rb", "a\n\n", "\r\n", "\r\na\r\nb\nx\r", "🌿\n€\r\n\n", "abc\r\r\nend"]) {
    for (let i = 0; i <= raw.length; i++) {
      for (let j = i; j <= raw.length; j++) {
        let index = initialTextIndex(raw.slice(0, i));
        for (const text of [raw.slice(i, j), raw.slice(j)]) {
          index = appendTextPage(index, indexTextPage(text, index.endsInCR, MAX_DISPLAY_LINES));
        }
        verify(index, raw);
      }
    }
  }
});

test("text beyond the line ceiling is counted and kept only for full copy", () => {
  const first = initialTextIndex("\n".repeat(MAX_DISPLAY_LINES - 1) + "visible");
  const last = appendTextPage(first, indexTextPage("\nhidden\nlast\n", false, 1));
  assert.equal(last.lineCount, MAX_DISPLAY_LINES + 2);
  assert.equal(last.pages[1]?.starts.length, 1);
  assert.equal(readTextLine(last, MAX_DISPLAY_LINES - 1), "visible");
  assert.equal(readTextLine(last, MAX_DISPLAY_LINES), "");
  assert.ok(last.pages.map((p) => p.text).join("").endsWith("hidden\nlast\n"));
});

test("sparse and dense scans preserve the same offsets even after reaching the display cap", () => {
  for (const separator of ["\n", "\r", "\r\n"]) {
    const dense = ("x" + separator).repeat(180);
    const sparse = ("log record".repeat(8) + separator).repeat(80);
    for (const text of [sparse, dense, sparse + dense.repeat(5), dense + sparse]) {
      verify(initialTextIndex(text), text);
      const offsets = Array.from(text.matchAll(/\r\n?|\n/gu), (m) => m.index + m[0].length);
      for (const remaining of [0, 1, 63, 64, 65, 100, offsets.length]) {
        const page = indexTextPage(text, false, remaining);
        assert.equal(page.breaks, offsets.length);
        assert.deepEqual([...page.starts], offsets.slice(0, remaining));
      }
    }
  }
});

test("short reads assemble bounded pages and recover a split UTF-8 sequence", async () => {
  const value = "x".repeat(PREVIEW_RANGE_BYTES - 1) + "🌱\r\nend\n";
  const src = new TextEncoder().encode(value);
  let index = emptyTextIndex;
  let calls = 0;
  await streamTextPreview({
    path: "/log", index, offset: 0, end: src.length, signal: new AbortController().signal,
    async readFileRange({ offset, length }) {
      calls++;
      assert.ok(length <= PREVIEW_RANGE_BYTES);
      return src.subarray(offset, offset + Math.min(length, 4097));
    },
    onPage(page) { index = page; },
  });
  assert.ok(calls > 60);
  assert.equal(index.pages.length, 2);
  verify(index, value);
});

test("no stale replies after abort and no binary or malformed UTF-8 accepted", async () => {
  for (const input of [[0], [255], [226], [1]]) {
    const controller = new AbortController();
    await assert.rejects(streamTextPreview({
      path: "/log", index: emptyTextIndex, offset: 0, end: 1, signal: controller.signal,
      async readFileRange() {
        if (input[0] === 1) controller.abort();
        return Uint8Array.from(input);
      },
      onPage() { assert.fail("unexpected page"); },
    }), input[0] === 1 ? /abort/iu : /binary|encoded|utf-8/iu);
  }
});

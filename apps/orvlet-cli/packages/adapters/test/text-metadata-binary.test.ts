// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/text-metadata-binary.test.ts
// Content-based binary detection (specs/document-reading.md "Other binary files"): NUL bytes and
// control-byte-heavy content fail decoding with the port error code "binary", distinct from the
// "unsupported" refusal for text in an undecodable encoding; plain UTF-8 still decodes.
import assert from "node:assert/strict";
import test from "node:test";
import { decodeTextBuffer, detectTextEncoding } from "../src/fs/text-metadata.ts";

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

test("a buffer with a NUL byte is refused as binary", () => {
  const buffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
  assert.throws(
    () => decodeTextBuffer({ buffer, path: "/work/blob.dat" }),
    (error: unknown) => errorCode(error) === "binary" && /binary/iu.test((error as Error).message),
  );
});

test("control-byte-heavy content without NUL is refused as binary", () => {
  const buffer = Buffer.from(Array.from({ length: 64 }, (_, index) => (index % 2 === 0 ? 0x01 : 0x02)));
  assert.throws(
    () => detectTextEncoding(buffer, "/work/blob.dat"),
    (error: unknown) => errorCode(error) === "binary",
  );
});

test("text in an undecodable encoding is refused as unsupported, not binary", () => {
  // 0xc3 starts a two-byte UTF-8 sequence and 0x28 is not a continuation byte; neither is a
  // valid GBK pair, and the bytes carry no NUL or control-byte density. This is text in an
  // encoding the reader does not know, which must stay distinct from a binary refusal.
  const buffer = Buffer.from([0xc3, 0x28, 0xc3, 0x28]);
  assert.throws(
    () => detectTextEncoding(buffer, "/work/legacy.txt"),
    (error: unknown) => errorCode(error) === "unsupported" && !/binary/iu.test((error as Error).message),
  );
});

test("plain UTF-8 text still decodes as UTF-8", () => {
  const decoded = decodeTextBuffer({ buffer: Buffer.from("hello\nworld\n", "utf8"), path: "/work/a.txt" });
  assert.equal(decoded.content, "hello\nworld\n");
  assert.equal(decoded.encoding, "utf8");
});

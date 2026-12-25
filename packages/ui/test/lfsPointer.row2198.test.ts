// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import { formatLfsSize, parseLfsPointer } from "../src/lfs/lfsPointer.js";

const OID = "4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393";
const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${OID}\nsize 12345\n`;

test("a Git LFS pointer is parsed; real files and malformed pointers are not", () => {
  assert.deepEqual(parseLfsPointer(pointer), { oid: OID, size: 12345 });
  assert.deepEqual(parseLfsPointer(pointer.replace(/\n/gu, "\r\n")), { oid: OID, size: 12345 });
  assert.deepEqual(parseLfsPointer(`${pointer}ext-0-foo sha256:abc\n`), { oid: OID, size: 12345 }, "extension lines are allowed");
  assert.equal(parseLfsPointer("hello\nworld\n"), null);
  assert.equal(parseLfsPointer(pointer.replace("sha256:", "md5:")), null);
  assert.equal(parseLfsPointer(pointer.replace(OID, OID.slice(1))), null);
  assert.equal(parseLfsPointer(`version https://git-lfs.github.com/spec/v1\nsize 1\n`), null);
  assert.equal(parseLfsPointer(`${pointer}GARBAGE\n`), null);
  assert.equal(parseLfsPointer(`${pointer}${"x".repeat(2_000)}`), null, "bigger than a pointer");
  assert.equal(parseLfsPointer(null), null);
});

test("sizes read naturally", () => {
  assert.equal(formatLfsSize(12), "12 bytes");
  assert.equal(formatLfsSize(2048), "2.0 KB");
  assert.equal(formatLfsSize(5 * 1024 ** 2), "5.0 MB");
  assert.equal(formatLfsSize(3 * 1024 ** 3), "3.00 GB");
});

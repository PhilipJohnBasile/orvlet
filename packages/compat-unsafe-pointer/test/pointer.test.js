// Run: node --test packages/compat-unsafe-pointer/test/pointer.test.js
// Orvlet's replacement must keep the four conversions its callers rely on (specs/release-provenance-sbom.md).
"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const {
  unsafePointerOf,
  unsafeBigIntPointerOf,
  unsafeArrayBufferAt,
  unsafeCountNonNullBytes,
} = require("../index.js");

test("an address reads the same bytes back through a zero-copy ArrayBuffer", () => {
  const buffer = Buffer.from("hello\0world", "latin1");
  const pointer = unsafePointerOf(buffer);
  const view = Buffer.from(unsafeArrayBufferAt(pointer, 0, buffer.length));
  assert.equal(view.toString("latin1"), "hello\0world");
  assert.equal(unsafeBigIntPointerOf(buffer), BigInt(pointer));
});

test("the view aliases the caller's memory instead of copying it", () => {
  const buffer = Buffer.alloc(4, 7);
  const view = new Uint8Array(unsafeArrayBufferAt(unsafePointerOf(buffer), 0, 4));
  view[1] = 9;
  assert.equal(buffer[1], 9, "a write through the view reaches the original memory");
});

test("a typed-array view starts at its own first byte", () => {
  const whole = new Uint8Array([1, 2, 3, 4]);
  const part = whole.subarray(2);
  const view = new Uint8Array(unsafeArrayBufferAt(unsafePointerOf(part), 0, part.length));
  assert.deepEqual([...view], [3, 4]);
});

test("null-byte counting is bounded and reports a missing terminator", () => {
  const buffer = Buffer.from("abc\0rest", "latin1");
  const pointer = unsafePointerOf(buffer);
  assert.equal(unsafeCountNonNullBytes(pointer, buffer.length), 3);
  assert.equal(unsafeCountNonNullBytes(pointer, 3), -1, "no null within the requested window");
  assert.equal(unsafeCountNonNullBytes(pointer, -1), 3, "unbounded count stops at the first null");
});

test("an empty window never reads the byte before the view", () => {
  const storage = Buffer.from([0, 65, 0]);
  const pointer = unsafePointerOf(storage.subarray(1));
  assert.equal(unsafeCountNonNullBytes(pointer, 0), -1);
  storage[0] = 66;
  assert.equal(unsafeCountNonNullBytes(pointer, 0), -1);
  assert.equal(unsafeCountNonNullBytes(pointer, 1), -1);
  assert.equal(unsafeCountNonNullBytes(pointer, 2), 1);
  assert.equal(unsafeCountNonNullBytes(0, 0), -1);
  assert.throws(() => unsafeCountNonNullBytes(0, 1), RangeError);
  assert.throws(() => unsafeCountNonNullBytes(pointer), TypeError);
});

test("only the explicit unbounded sentinel and whole byte counts are accepted", () => {
  const storage = Buffer.from([65, 0]);
  const pointer = unsafeBigIntPointerOf(storage);
  for (const limit of [-2, -0.25, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => unsafeCountNonNullBytes(pointer, limit), RangeError);
  }
  assert.equal(unsafeCountNonNullBytes(pointer, -1), 1);
});

test("bad inputs are refused instead of handing out memory", () => {
  assert.throws(() => unsafePointerOf({}), TypeError);
  assert.throws(() => unsafeArrayBufferAt(unsafePointerOf(Buffer.alloc(1)), 0, 0), RangeError);
});

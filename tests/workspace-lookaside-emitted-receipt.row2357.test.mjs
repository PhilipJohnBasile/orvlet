// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import { readEmittedTokenReceipt } from "./fixtures/row2357/emitted-token-receipt.mjs";
const receipt = { version: 1, algorithm: "sha256-int32le", output_tokens: 105, request_id: "response-id", route: "mtp", available: true, sha256: "f".repeat(64), token_count: 105 };
const expected = { requestId: "response-id", expectedRoute: "mtp", outputTokens: 105 };
const line = (value) => `[orvlet-engine] emitted_token_receipt: ${JSON.stringify(value)}\n`;
test("actual response ID isolates an available exact-count receipt from an unrelated warmup", () => {
  const log = line({ ...receipt, request_id: "warmup-id", sha256: "a".repeat(64) }) + line(receipt);
  assert.deepEqual(readEmittedTokenReceipt(log, expected), receipt);
});
test("unavailable, duplicate, malformed, wrong-route/count/id and overflow receipts fail closed", () => {
  for (const patch of [{ available: false }, { request_id: "wrong" }, { route: "serial" }, { token_count: 104 },
    { token_count: 4097 }, { token_count: 1.5 }, { sha256: "not-a-hash" }]) {
    assert.equal(readEmittedTokenReceipt(line({ ...receipt, ...patch }), expected), undefined);
  }
  assert.equal(readEmittedTokenReceipt(line(receipt) + line(receipt), expected), undefined);
  assert.equal(readEmittedTokenReceipt('[orvlet-engine] emitted_token_receipt: broken\n' + line(receipt), expected), undefined);
  assert.equal(readEmittedTokenReceipt(line(receipt), { ...expected, requestId: undefined }), undefined);
});

test("version, byte encoding and declared emitted count are mandatory", () => {
  for (const patch of [{ version: undefined }, { version: 2 }, { algorithm: undefined },
    { algorithm: "sha256-int32be" }, { output_tokens: undefined }, { output_tokens: 104 }]) {
    assert.equal(readEmittedTokenReceipt(line({ ...receipt, ...patch }), expected), undefined);
  }
});

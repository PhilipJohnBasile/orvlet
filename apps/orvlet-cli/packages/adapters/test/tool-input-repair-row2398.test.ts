// Row 2398 (specs/tool-input-repair.md): a streamed tool call that ends mid-string is repaired when that is
// unambiguous; otherwise the model gets a clear error and the tool is not run.
import assert from "node:assert/strict";
import test from "node:test";
import { readUnparsedToolInput } from "@orvlet/contracts";
import { normalizeModelToolInput, repairTruncatedToolJson } from "../src/model/tool-input-normalization.ts";

const opts = { source: "streamText", toolName: "Write" } as const;

test("an unterminated string value and open objects are closed", () => {
  assert.deepEqual(repairTruncatedToolJson('{"path":"a.txt","content":"hello wor'), { path: "a.txt", content: "hello wor" });
  assert.deepEqual(repairTruncatedToolJson('{"a":{"b":["x","y'), { a: { b: ["x", "y"] } });
  assert.deepEqual(repairTruncatedToolJson('{"a":"done"'), { a: "done" });
  assert.deepEqual(repairTruncatedToolJson('{"n":[1,2,3]'), { n: [1, 2, 3] });
});

test("ambiguous truncations are not repaired", () => {
  for (const text of ['{"a":', '{"a"', '{"a":"x",', '{"a":12', '{"a":tr', '{"a":"x\\', '{"a":"x\\u00', '{"ke', "plain text", '{"a":}']) {
    assert.equal(repairTruncatedToolJson(text), undefined, text);
  }
});

test("normalization repairs when it can and marks unparsed JSON with UNPARSED_TOOL_INPUT when it cannot", () => {
  assert.deepEqual(normalizeModelToolInput('{"content":"abc', opts), { content: "abc" });
  const refused = normalizeModelToolInput('{"content":', opts);
  assert.deepEqual(Object.keys(refused as Record<string, unknown>), []);
  assert.equal(JSON.stringify(refused), "{}");
  const unparsed = readUnparsedToolInput(refused);
  assert.ok(unparsed);
  assert.equal(unparsed.preview, '{"content":');
  assert.equal(unparsed.length, '{"content":'.length);
  assert.equal(typeof unparsed.parseError, "string");
  assert.ok((unparsed.parseError?.length ?? 0) > 0 && (unparsed.parseError?.length ?? 0) <= 200);
  assert.deepEqual(normalizeModelToolInput("   ", opts), {});
  assert.equal(readUnparsedToolInput(normalizeModelToolInput("   ", opts)), undefined);
  assert.deepEqual(normalizeModelToolInput("null", opts), {});
  assert.equal(readUnparsedToolInput(normalizeModelToolInput("null", opts)), undefined);
  assert.deepEqual(normalizeModelToolInput('{"ok":true}', opts), { ok: true });
  assert.deepEqual(normalizeModelToolInput(undefined, opts), {});
});

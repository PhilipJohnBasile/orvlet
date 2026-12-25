import assert from "node:assert/strict";
import test from "node:test";
import { assistantTextRowSchema } from "../packages/shared/src/orvlet-protocol-v4/rows.ts";

test("an exact reply retains its own immutable coding-taste attribution", () => {
  const tasteAttribution = {
    version: 1,
    source: "workspace-instructions",
    instructionHash: "a".repeat(64),
    preferences: [{ id: "js:quotes", text: "Use single quotes." }],
  };
  const row = assistantTextRowSchema.parse({
    rowId: 1, turnId: "turn-a", entityId: "message-a", kind: "assistantText", text: "First reply",
    state: "complete", createdAt: Date.parse("2026-11-07T12:00:00.000Z"), createdAtSeq: 1, tasteAttribution,
  });
  assert.deepEqual((row as Record<string, unknown>).tasteAttribution, tasteAttribution);
});


test("reply attribution transport rejects oversized labels and invalid hashes", () => {
  const row = { rowId: 1, turnId: "a", kind: "assistantText", text: "Reply", state: "complete", createdAt: 1, createdAtSeq: 1 };
  for (const tasteAttribution of [
    { version: 1, source: "workspace-instructions", instructionHash: "not-a-hash", preferences: [] },
    { version: 1, source: "external-agent", instructionHash: "a".repeat(64), preferences: [{ id: "x", text: "x".repeat(301) }] },
  ]) assert.equal(assistantTextRowSchema.safeParse({ ...row, tasteAttribution }).success, false);
  assert.equal(assistantTextRowSchema.safeParse(row).success, true, "legacy replies remain readable");
});

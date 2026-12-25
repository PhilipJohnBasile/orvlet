// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/shared/test/composerContextClipboard.test.ts

import assert from "node:assert/strict";
import test from "node:test";
import {
  ORVLET_COMPOSER_SNAPSHOT_MIME,
  parseComposerSnapshotJson,
  serializeComposerSnapshot,
} from "../src/composer-context-clipboard.js";

test("serializeComposerSnapshot and parseComposerSnapshotJson round-trip all chip kinds", () => {
  const serialized = serializeComposerSnapshot({
    text: "Please check these references",
    chips: [
      { kind: "file", path: "src/app.ts", startLine: 10, endLine: 25 },
      { kind: "selection", sourceRowId: 4, sourceRole: "assistant", sourceLabel: "Assistant", excerpt: "Key excerpt" },
      { kind: "quote", sourceRowId: 7, authorLabel: "Assistant", excerpt: "We should split this hook." },
      { kind: "sideChat", childSessionId: "side-1", parentSessionId: "main-1", title: "API notes", summary: "Q: Rate limit?\nA: 60/min." },
      { kind: "codeComment", filePath: "src/api.ts", startLine: 42, endLine: 45, comment: "Guard null header" },
    ],
  });

  assert.ok(serialized);
  assert.equal(serialized.mime, ORVLET_COMPOSER_SNAPSHOT_MIME);
  assert.match(serialized.plainText, /Please check these references/u);
  assert.match(serialized.plainText, /@src\/app\.ts:10-25/u);
  assert.match(serialized.plainText, /> Replying to Assistant:/u);
  assert.match(serialized.plainText, /\[Side chat: API notes\]/u);
  assert.match(serialized.plainText, /\[Comment on src\/api\.ts:L42-L45\] Guard null header/u);

  const parsed = parseComposerSnapshotJson(serialized.json);
  assert.ok(parsed);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.text, "Please check these references");
  assert.equal(parsed.chips.length, 5);
  assert.equal(parsed.chips[3]?.kind, "sideChat");
});

test("parseComposerSnapshotJson rejects malformed, wrong-version, or oversized payloads", () => {
  assert.equal(parseComposerSnapshotJson(""), null);
  assert.equal(parseComposerSnapshotJson("{not-json"), null);
  assert.equal(parseComposerSnapshotJson(JSON.stringify({ version: 2, text: "hi", chips: [] })), null);
  assert.equal(
    parseComposerSnapshotJson(JSON.stringify({ version: 1, text: "hi", chips: [{ kind: "unknown" }] })),
    null,
  );
  assert.equal(parseComposerSnapshotJson("x".repeat(200_000)), null);
});

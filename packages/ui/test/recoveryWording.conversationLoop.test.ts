// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Recovery and compaction wording (specs/failed-turn-notice.md, "Wording"). Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/recoveryWording.conversationLoop.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.js";

test("recovery labels name their object instead of a bare Resume", () => {
  assert.equal(enUS["chat.queue.resume"], "Resume queue");
  assert.equal(enUS["interruptedTurn.resume"], "Resume turn");
  assert.equal(enUS["chat.resume.action"], "Resume session");
  assert.equal(enUS["taskList.resume"], "Resume task");
  assert.equal(enUS["chat.stoppedRun.continue"], "Continue");
  assert.equal(enUS["chat.turnFailed.continue"], "Continue");
});

test("context compaction strings say compact, matching /compact", () => {
  const keys = Object.keys(enUS).filter((key) => key.startsWith("chat.contextCompaction."));
  assert.ok(keys.length > 5);
  for (const key of keys) assert.doesNotMatch(enUS[key] ?? "", /compress/iu, key);
});

test("the error boundary copy points at the local log and the restart label is in the catalog", () => {
  assert.match(enUS["appError.hint"] ?? "", /local log/u);
  assert.match(enUS["appError.sectionHint"] ?? "", /local log/u);
  assert.equal(enUS["appError.restart"], "Restart Orvlet");
});

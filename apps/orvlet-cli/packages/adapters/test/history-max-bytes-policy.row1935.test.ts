// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/history-max-bytes-policy.row1935.test.ts
// Row 1935: a project file may only lower the user's prompt-history byte cap, never remove or raise it.
import assert from "node:assert/strict";
import test from "node:test";
import { applyProjectConfigPolicy } from "../src/config/project-config-policy.ts";
import { inputHistoryEntryBytes } from "../src/storage/session-store/repositories/input-history.ts";

const context = (historyMaxBytes?: number) => ({ folderTrusted: true, modeLimit: "build" as const, historyMaxBytes });

test("a project may lower the cap or set one when the user has none", () => {
  assert.equal(applyProjectConfigPolicy({ history: { maxBytes: 2048 } }, context(4096)).config.history?.maxBytes, 2048);
  assert.equal(applyProjectConfigPolicy({ history: { maxBytes: 2048 } }, context(0)).config.history?.maxBytes, 2048);
  assert.equal(applyProjectConfigPolicy({ history: { maxBytes: 2048 } }, context()).config.history?.maxBytes, 2048);
});

test("a project cannot raise or remove the user's cap", () => {
  const raised = applyProjectConfigPolicy({ history: { maxBytes: 8192 } }, context(4096));
  assert.equal(raised.config.history, undefined);
  assert.deepEqual(raised.userOnly, ["history.maxBytes"]);
  const removed = applyProjectConfigPolicy({ history: { maxBytes: 0 } }, context(4096));
  assert.equal(removed.config.history, undefined);
  assert.deepEqual(removed.userOnly, ["history.maxBytes"]);
});

test("an entry's size counts its text and attachment references in bytes", () => {
  assert.equal(inputHistoryEntryBytes({ text: "abc" }), 3 + 2);
  assert.equal(inputHistoryEntryBytes({ text: "é" }), 2 + 2);
  assert.ok(inputHistoryEntryBytes({ text: "a", attachments: [{ type: "file", path: "/w/x.txt" }] }) > 10);
});

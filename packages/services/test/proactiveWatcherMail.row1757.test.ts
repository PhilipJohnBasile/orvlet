// The Mail source of the proactive watcher (specs/proactive-watcher.md, "Connected sources").
// Run with: pnpm exec tsx --test packages/services/test/proactiveWatcherMail.row1757.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  createProactiveWatcherMailSource,
  proactiveWatcherMailItems,
} from "../src/proactive-watcher/proactiveWatcherMailSource.js";

const now = Date.UTC(2026, 9, 29, 12);

test("recent Inbox messages become source items with no body", () => {
  const items = proactiveWatcherMailItems(
    [
      { id: "a", mailbox: "INBOX", sender: "Acme <billing@acme.test>", subject: "Invoice INV-42", receivedAt: now - 3_600_000, body: "SECRET BODY" },
      { id: "old", mailbox: "INBOX", sender: "Old", subject: "Old invoice", receivedAt: now - 8 * 86_400_000 },
      { id: "future", mailbox: "INBOX", sender: "Future", subject: "Future invoice", receivedAt: now + 60_000 },
    ],
    now - 86_400_000,
    now,
  );
  assert.equal(items.length, 1);
  assert.deepEqual(items[0], {
    id: "mail:a",
    source: "Mail",
    title: "Invoice INV-42",
    summary: "Acme <billing@acme.test> · INBOX",
    occurredAt: now - 3_600_000,
    needsAttention: true,
    priority: 2,
  });
  assert.equal(JSON.stringify(items).includes("SECRET BODY"), false);
});

test("a message without a subject still has a bounded title", () => {
  const [item] = proactiveWatcherMailItems(
    [{ id: "b", mailbox: "INBOX", sender: "Alex", subject: "", receivedAt: now - 1_000 }],
    now - 60_000,
    now,
  );
  assert.equal(item?.title, "(no subject)");
});

test("the adapter is absent without the local Mail helper", () => {
  assert.equal(createProactiveWatcherMailSource({ helperPath: undefined, env: {} }), null);
  assert.equal(createProactiveWatcherMailSource({ helperPath: "  ", env: {} }), null);
});

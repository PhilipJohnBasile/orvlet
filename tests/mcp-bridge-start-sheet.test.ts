// Run with: pnpm exec tsx --test tests/mcp-bridge-start-sheet.test.ts
// specs/mcp-server-mode.md, "Starting a task": the "start a task?" sheet shows a short prompt whole,
// and for a long prompt says that it is shortened and how long the whole prompt is.
import assert from "node:assert/strict";
import test from "node:test";
import { describeMcpBridgeStartSheet } from "../packages/desktop/src/main/mcpBridge/mcpBridgeStartSheet.ts";

const BASE = { client: { name: "Claude", version: "1" }, projectName: "app", workspace: "/work/app", mode: "ask" as const };

test("a short prompt is shown whole", () => {
  const sheet = describeMcpBridgeStartSheet({ ...BASE, prompt: "Fix the tests" });
  assert.equal(sheet.message, "An app that calls itself “Claude” wants to start a task in app");
  assert.match(sheet.detail, /Mode: Ask before changes\./u);
  assert.match(sheet.detail, /\nFix the tests$/u);
  assert.doesNotMatch(sheet.detail, /shortened/u);
});

test("a long prompt says it is shortened and gives the total length", () => {
  const prompt = `${"a".repeat(3_000)}HIDDEN-TAIL`;
  const sheet = describeMcpBridgeStartSheet({ ...BASE, mode: "plan", prompt });
  assert.match(sheet.detail, /Mode: Plan \(no changes\)\./u);
  assert.doesNotMatch(sheet.detail, /HIDDEN-TAIL/u);
  assert.match(sheet.detail, /shortened/u);
  assert.match(sheet.detail, /3,011 characters/u);
  assert.ok(sheet.detail.length < 3_000);
});

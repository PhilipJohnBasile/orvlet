import assert from "node:assert/strict";
import test from "node:test";
import type { AiAttribution } from "../src/ai-participants.ts";
import { aiEgressLogRecord, evaluateAiEgress } from "../src/ai-egress.ts";

const ai = (id: string, location: AiAttribution["location"], providerId?: string): AiAttribution => ({
  runner: "external",
  id,
  integration: id,
  title: id.toUpperCase(),
  location,
  ...(providerId ? { providerId } : {}),
});
const open = { workOffline: false, restrictedProfile: false };

test("a change to a cloud AI shows the receiving provider; a local one says it stays on this Mac", () => {
  const cloud = evaluateAiEgress(ai("local", "local"), ai("claude", "cloud", "anthropic"), open);
  assert.ok(cloud.allowed && cloud.notice);
  assert.match(cloud.notice!.message, /cloud provider: CLAUDE \(anthropic\)/);
  assert.match(cloud.notice!.message, /secrets are not included/);
  const local = evaluateAiEgress(ai("claude", "cloud"), ai("local", "local"), open);
  assert.ok(local.allowed && local.notice);
  assert.match(local.notice!.message, /stays on this Mac/);
});

test("Work offline and the restricted profile refuse a transfer off this Mac but allow local", () => {
  const offline = evaluateAiEgress(ai("local", "local"), ai("claude", "cloud"), { ...open, workOffline: true });
  assert.equal(offline.allowed, false);
  const restricted = evaluateAiEgress(ai("local", "local"), ai("codex", "agent"), { ...open, restrictedProfile: true });
  assert.equal(restricted.allowed, false);
  assert.equal(evaluateAiEgress(ai("claude", "cloud"), ai("local", "local"), { workOffline: true, restrictedProfile: true }).allowed, true);
});

test("the log record carries counts, never message text", () => {
  const record = aiEgressLogRecord(ai("local", "local"), ai("claude", "cloud", "anthropic"), { includedMessages: 6, excludedPrivateMessages: 1, redactedSecrets: 2 }, 42);
  assert.deepEqual(Object.keys(record).sort(), ["at", "excludedPrivateMessages", "fromAiId", "includedMessages", "kind", "location", "providerId", "redactedSecrets", "toAiId", "toTitle"]);
});

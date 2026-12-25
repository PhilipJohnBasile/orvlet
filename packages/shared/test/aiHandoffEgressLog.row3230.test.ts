// Run with: pnpm exec tsx --test packages/shared/test/aiHandoffEgressLog.row3230.test.ts
// specs/multi-ai-chat.md (row 3230): a change-of-AI transfer is one connection-log record, counts only.
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOfflineModeState, installNodeOfflineGuard, networkAuditFilePath, recordNetworkAuditEntry } from "../src/node/offline-guard.ts";
import { aiEgressAuditEntry } from "../src/ai-egress.ts";
import { parseNetworkAuditLines } from "../src/offline-mode.ts";

test("handoff records are written even when allowed connections are not, never collapsed, and carry no text", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-egress-"));
  const settings = join(home, "setting.json");
  installNodeOfflineGuard({ state: createOfflineModeState({ settingsFile: settings, env: {} }), processLabel: "agent", auditFile: networkAuditFilePath(settings) });
  const base = { kind: "ai-handoff-egress" as const, at: Date.now(), fromAiId: "orvlet", toAiId: "fake", toTitle: "Fake Agent", location: "agent" as const, includedMessages: 3, excludedPrivateMessages: 1, redactedSecrets: 2 };
  assert.equal(recordNetworkAuditEntry(aiEgressAuditEntry(base, "allowed", 1)), true);
  recordNetworkAuditEntry(aiEgressAuditEntry(base, "allowed", 1));
  recordNetworkAuditEntry(aiEgressAuditEntry({ ...base, includedMessages: 0 }, "blocked", 1));
  await new Promise((resolve) => setTimeout(resolve, 200));
  const text = await readFile(networkAuditFilePath(settings), "utf8");
  const entries = parseNetworkAuditLines(text);
  assert.equal(entries.length, 3);
  assert.equal(entries[0]?.host, "Fake Agent");
  assert.deepEqual(entries[0]?.handoff, { fromAiId: "orvlet", toAiId: "fake", location: "agent", includedMessages: 3, excludedPrivateMessages: 1, redactedSecrets: 2 });
  assert.equal(entries[2]?.decision, "blocked");
});

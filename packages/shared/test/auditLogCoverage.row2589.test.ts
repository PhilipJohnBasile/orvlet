// Row 2589 (specs/audit-log.md, "Coverage and gaps"): the Insights activity log names the gaps in a
// host's hash chain: missing entries, unsigned entries, no signing key, an unreadable log, and the
// documented scope limit. Pure; the UI lists these next to the entries.
import assert from "node:assert/strict";
import test from "node:test";
import type { AuditLogEntry } from "../src/audit-log.ts";
import { auditCoverageGaps } from "../src/audit-log-coverage.ts";

const entry = (seq: number, extra: Partial<AuditLogEntry> = {}): AuditLogEntry => ({
  seq,
  time: seq,
  sessionId: "s",
  kind: "execution",
  toolName: "Bash",
  toolCallId: `c${seq}`,
  outcome: "completed",
  prevHash: "0".repeat(64),
  hash: "1".repeat(64),
  keyId: "0123456789abcdef",
  signature: "sig",
  ...extra,
});
const kinds = (gaps: ReturnType<typeof auditCoverageGaps>) => gaps.map((gap) => gap.kind);

test("a complete signed chain has only the documented scope gap", () => {
  assert.deepEqual(kinds(auditCoverageGaps({ entries: [entry(1), entry(2)], keyId: "0123456789abcdef" })), ["scope"]);
});

test("a missing entry and an unsigned entry are named with their sequence numbers", () => {
  const gaps = auditCoverageGaps({
    entries: [entry(1), entry(3, { keyId: undefined, signature: undefined })],
    keyId: "0123456789abcdef",
  });
  assert.equal(kinds(gaps).includes("missing-entry"), true);
  assert.equal(gaps.find((gap) => gap.kind === "missing-entry")?.seq, 2);
  assert.equal(gaps.find((gap) => gap.kind === "unsigned-entry")?.seq, 3);
});

test("no signing key, an empty log and an unreadable log are gaps", () => {
  assert.equal(kinds(auditCoverageGaps({ entries: [entry(1, { keyId: undefined, signature: undefined })] })).includes("unsigned-host"), true);
  assert.equal(kinds(auditCoverageGaps({ entries: [] })).includes("empty"), true);
  assert.equal(kinds(auditCoverageGaps({ entries: [], error: "permission denied" })).includes("unreadable"), true);
});

test("entries given out of order are sorted before gaps are counted", () => {
  const gaps = auditCoverageGaps({ entries: [entry(3), entry(1), entry(7)], keyId: "0123456789abcdef" });
  assert.equal(gaps.filter((gap) => gap.kind === "missing-entry").length, 1);
  assert.match(gaps.find((gap) => gap.kind === "missing-entry")!.text, /Entry 2/u);
});

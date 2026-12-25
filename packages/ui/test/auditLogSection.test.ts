// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/auditLogSection.test.ts
// specs/audit-log.md: Settings → Audit log reads one log per machine (this Mac and each remote
// connection in the window) and filters every host's entries the same way.
import assert from "node:assert/strict";
import test from "node:test";
import type { AuditLogEntry } from "@orvlet/shared";
import { auditLogHosts, auditSigningStatus, auditVerifyLaterProblems, auditVerifyMessage, filterAuditEntries } from "../src/settings/AuditLogSection.js";

const tab = (overrides: Record<string, unknown>) =>
  ({ kind: "workspace", id: String(Math.random()), label: "p", workspacePath: "/p", ...overrides }) as never;

test("one reader for this Mac and one per remote connection, never merged by path", () => {
  const hosts = auditLogHosts([
    tab({ workspacePath: "/work/a" }),
    tab({ workspacePath: "/work/b" }),
    tab({ workspacePath: "/work/a", remoteSessionId: "r1", workspaceIdentity: "ssh://build/work/a", remoteTarget: { kind: "ssh", host: "build", username: "me" } }),
    tab({ workspacePath: "/srv", remoteSessionId: "r2", remoteTarget: { kind: "docker", container: "dev" } }),
  ]);
  assert.deepEqual(
    hosts.map((host) => [host.key, host.label, host.workspacePath, host.remoteSessionId ?? null]),
    [
      ["local", "This Mac", "/work/a", null],
      ["remote:r1", "Remote: build", "/work/a", "r1"],
      ["remote:r2", "Remote: dev", "/srv", "r2"],
    ],
  );
  assert.equal(hosts[1]!.workspaceIdentity, "ssh://build/work/a");
});

test("the filter matches tool, project identity and task, and the outcome", () => {
  const entry = (seq: number, overrides: Partial<AuditLogEntry>): AuditLogEntry => ({
    seq,
    time: seq,
    sessionId: `sess_${seq}`,
    kind: "execution",
    toolName: "Bash",
    toolCallId: `call_${seq}`,
    outcome: "completed",
    prevHash: "0".repeat(64),
    hash: "1".repeat(64),
    ...overrides,
  });
  const entries = [
    entry(1, { toolName: "Bash", workspaceIdentity: "ssh://build/srv" }),
    entry(2, { toolName: "Edit", outcome: "failed" }),
    entry(3, { kind: "approval", outcome: "denied", toolName: "Bash" }),
  ];
  assert.deepEqual(filterAuditEntries(entries, { text: "bash", outcome: "all" }).map((e) => e.seq), [1, 3]);
  assert.deepEqual(filterAuditEntries(entries, { text: "ssh://build", outcome: "all" }).map((e) => e.seq), [1]);
  assert.deepEqual(filterAuditEntries(entries, { text: "", outcome: "denied" }).map((e) => e.seq), [3]);
  assert.deepEqual(filterAuditEntries(entries, { text: "sess_2", outcome: "failed" }).map((e) => e.seq), [2]);
});

test("the Verify line says what was checked, and never calls an unchecked log verified", () => {
  const base = { ok: true, checked: 3, signed: 3, unsigned: 0, unverifiedSignatures: 0 };
  assert.equal(
    auditVerifyMessage({ ...base, keyId: "0123456789abcdef", anchoredSeq: 3 }),
    "Verified: 3 entries, all signed with key 0123456789abcdef. Matches this host's record of entry 3.",
  );
  assert.match(auditVerifyMessage({ ...base, checked: 0, signed: 0, keyId: "0123456789abcdef" }), /empty/u);
  assert.match(auditVerifyMessage({ ...base, signed: 0, unsigned: 3 }), /could not be checked/u);
  assert.doesNotMatch(auditVerifyMessage({ ...base, signed: 0, unsigned: 3 }), /^Verified/u);
  assert.equal(
    auditVerifyMessage({ ...base, ok: false, firstInvalidSeq: 4, problem: "newer entries were removed." }),
    "Does not verify at entry 4: newer entries were removed.",
  );
});

test("the signing line names the Secure Enclave key, and never hides a software fallback or a failure", () => {
  // specs/audit-log-secure-enclave-v153.md
  assert.equal(
    auditSigningStatus({ keyId: "0123456789abcdef", signingBackend: "secure-enclave-p256" }),
    "Signed with Secure Enclave key 0123456789abcdef (hardware, cannot be exported).",
  );
  assert.equal(
    auditSigningStatus({
      keyId: "0123456789abcdef",
      signingBackend: "software-ed25519",
      signingNotice: "This Mac has no usable Secure Enclave.",
    }),
    "Signed with software key 0123456789abcdef (not hardware-backed): This Mac has no usable Secure Enclave.",
  );
  assert.match(
    auditSigningStatus({
      keyId: "0123456789abcdef",
      signingBackend: "secure-enclave-p256",
      signingNotice: "Secure Enclave signing is unavailable on this host: helper failed. New entries are not signed.",
    }),
    /^Secure Enclave key 0123456789abcdef: .*New entries are not signed\.$/u,
  );
  assert.equal(auditSigningStatus({}), "Entries are chained but not signed on this host.");
  const base = { ok: true, checked: 4, signed: 4, unsigned: 0, unverifiedSignatures: 0 };
  assert.equal(
    auditVerifyMessage({ ...base, keyId: "0123456789abcdef", anchoredSeq: 4, retiredKeys: [{ keyId: "fedcba9876543210", publicKey: "A".repeat(60) }] }),
    "Verified: 4 entries, all signed with this host's keys (newest 0123456789abcdef, 1 retired). Matches this host's record of entry 4.",
  );
});

test("Verify lists the problems after the first one, so an unsigned entry cannot hide a later change", () => {
  const failed = {
    ok: false,
    checked: 6,
    signed: 5,
    unsigned: 1,
    unverifiedSignatures: 0,
    firstInvalidSeq: 2,
    problem: "Entry 2 is not signed.",
    problems: [
      { seq: 2, problem: "Entry 2 is not signed." },
      { seq: 4, problem: "The entry was changed after it was written." },
    ],
    problemCount: 3,
  };
  assert.match(auditVerifyMessage(failed), /Does not verify at entry 2: Entry 2 is not signed\. \(3 problems in all\)/u);
  assert.deepEqual(auditVerifyLaterProblems(failed), [
    "Entry 4: The entry was changed after it was written.",
    "…and 1 more problems.",
  ]);
  assert.deepEqual(auditVerifyLaterProblems({ ok: true, checked: 1, signed: 1, unsigned: 0, unverifiedSignatures: 0 }), []);
});

// Row 1525 (specs/continuing-education-records.md): local continuing-education records, export,
// reviewed handoff payloads, dedupe and authoritative-receipt reconciliation. Pure domain model;
// no provider is contacted. Run: pnpm exec tsx --test tests/continuing-education-records-row1525.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  ContinuingEducationError,
  buildHandoffPayload,
  confirmCreditFromReceipt,
  createContinuingEducationRecord,
  creditStatusAt,
  exportContinuingEducationRecord,
  parseRecord,
  recordSubmission,
  revokeCredit,
  transitionRecord,
  type ContinuingEducationEvidence,
  type ContinuingEducationProvider,
} from "../packages/shared/src/continuing-education-records.ts";

const NOW = "2026-10-13T10:00:00.000Z";
const provider: ContinuingEducationProvider = { id: "prov-a", name: "Provider A", supported: true, issuesAuthoritativeReceipts: true };
const unsupported: ContinuingEducationProvider = { id: "prov-x", name: "Unlisted", supported: false, issuesAuthoritativeReceipts: false };
const approved: ContinuingEducationEvidence = { id: "ev1", label: "Quiz score note", sourceRevision: "rev-1", approvedForSubmission: true, containsPatientInformation: false, authorizedForExternalSubmission: false };
const unapproved: ContinuingEducationEvidence = { id: "ev2", label: "Private draft", sourceRevision: "rev-2", approvedForSubmission: false, containsPatientInformation: false, authorizedForExternalSubmission: false };
const patient: ContinuingEducationEvidence = { id: "ev3", label: "Case note with patient data", sourceRevision: "rev-3", approvedForSubmission: true, containsPatientInformation: true, authorizedForExternalSubmission: false };

function newRecord(evidence = [approved, unapproved]) {
  return createContinuingEducationRecord({ id: "rec-1", question: "Which guideline applies?", learningActivity: "Reviewed a module", now: NOW, evidence });
}

test("local record is created without an account and keeps its history", () => {
  const record = newRecord();
  assert.equal(record.state, "draft");
  assert.equal(record.history.length, 1);
  const exported = exportContinuingEducationRecord(record);
  assert.equal(exported.format, "orvlet.continuing-education.v1");
  assert.deepEqual(exported.record.evidence.map((item) => item.id), ["ev1"]);
  assert.equal(exported.omittedEvidenceCount, 1);
});

test("export never includes patient information even when approved", () => {
  const exported = exportContinuingEducationRecord(newRecord([approved, patient]));
  assert.deepEqual(exported.record.evidence.map((item) => item.id), ["ev1"]);
  assert.equal(exported.omittedEvidenceCount, 1);
});

test("invalid transitions are refused and history is append-only", () => {
  const record = newRecord();
  assert.throws(() => transitionRecord(record, "confirmed", { now: NOW, reason: "x" }), (error: unknown) => error instanceof ContinuingEducationError && error.code === "invalid_transition");
  const submitted = transitionRecord(record, "submitted", { now: NOW, reason: "x" });
  assert.equal(submitted.history.length, 2);
  assert.equal(record.history.length, 1, "original record object is not mutated");
});

test("unsupported providers and unauthorized patient information are refused", () => {
  assert.throws(() => buildHandoffPayload(newRecord(), unsupported), /not a supported/);
  assert.throws(() => buildHandoffPayload(newRecord([approved, patient]), provider), (error: unknown) => error instanceof ContinuingEducationError && error.code === "patient_information_excluded");
  assert.throws(() => buildHandoffPayload(newRecord([unapproved]), provider), (error: unknown) => error instanceof ContinuingEducationError && error.code === "evidence_not_approved");
});

test("payload digest is stable, reviewed and only contains approved evidence", () => {
  const first = buildHandoffPayload(newRecord(), provider);
  const second = buildHandoffPayload(newRecord(), provider);
  assert.equal(first.digest, second.digest);
  assert.equal(first.evidence.length, 1);
  assert.equal(first.evidence[0]?.id, "ev1");
  assert.ok(!JSON.stringify(first).includes("Private draft"));
});

test("duplicate submission of the same payload is refused", () => {
  const payload = buildHandoffPayload(newRecord(), provider);
  const submitted = recordSubmission(newRecord(), payload, NOW);
  assert.equal(submitted.state, "submitted");
  assert.throws(() => recordSubmission(submitted, payload, NOW), (error: unknown) => error instanceof ContinuingEducationError && error.code === "duplicate_receipt");
});

test("credits are confirmed only by an authoritative receipt from the same provider", () => {
  const payload = buildHandoffPayload(newRecord(), provider);
  const submitted = recordSubmission(newRecord(), payload, NOW);
  const base = { providerId: "prov-a", dedupeKey: payload.dedupeKey, creditAmount: 2, creditUnit: "hour", expiresAt: "2027-01-01T00:00:00.000Z", receivedAt: "2026-10-14T00:00:00.000Z" };
  assert.throws(() => confirmCreditFromReceipt(submitted, { ...base, receiptId: "r1", authoritative: false as unknown as true }, provider), (error: unknown) => error instanceof ContinuingEducationError && error.code === "receipt_not_authoritative");
  assert.throws(() => confirmCreditFromReceipt(submitted, { ...base, receiptId: "r1", providerId: "other", authoritative: true }, provider), (error: unknown) => error instanceof ContinuingEducationError && error.code === "receipt_provider_mismatch");
  const confirmed = confirmCreditFromReceipt(submitted, { ...base, receiptId: "r1", authoritative: true }, provider);
  assert.equal(confirmed.state, "confirmed");
  assert.equal(confirmed.credit?.amount, 2);
  assert.equal(creditStatusAt(confirmed, "2026-12-01T00:00:00.000Z"), "active");
  assert.equal(creditStatusAt(confirmed, "2027-02-01T00:00:00.000Z"), "expired");
  assert.throws(() => confirmCreditFromReceipt(confirmed, { ...base, receiptId: "r1", authoritative: true }, provider), (error: unknown) => error instanceof ContinuingEducationError);
});

test("revocation keeps the original credit and history", () => {
  const payload = buildHandoffPayload(newRecord(), provider);
  const confirmed = confirmCreditFromReceipt(recordSubmission(newRecord(), payload, NOW), { providerId: "prov-a", dedupeKey: payload.dedupeKey, receiptId: "r2", creditAmount: 1, creditUnit: "hour", expiresAt: null, receivedAt: NOW, authoritative: true }, provider);
  const revoked = revokeCredit(confirmed, "2026-11-01T00:00:00.000Z", "Provider revoked credit.");
  assert.equal(revoked.state, "revoked");
  assert.equal(revoked.credit?.amount, 1);
  assert.equal(creditStatusAt(revoked, NOW), "revoked");
  assert.equal(revoked.history.at(-1)?.from, "confirmed");
});

test("stored records are validated at the boundary", () => {
  assert.throws(() => parseRecord({ id: "bad" }), (error: unknown) => error instanceof ContinuingEducationError && error.code === "invalid_record");
});

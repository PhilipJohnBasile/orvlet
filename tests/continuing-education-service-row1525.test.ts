// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test tests/continuing-education-service-row1525.test.ts
// specs/continuing-education-records.md: the real Local Host service on a temporary data root and
// the loopback local test provider (not accredited). Local records without an account, export of
// chosen evidence, reviewed payloads only, patient-information exclusion, offline pending and
// explicit retry, duplicate submission, rejection, signed receipts, forged receipts, expiry,
// revocation, a restart (a new service on the same file) and a damaged file.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createContinuingEducationService } from "../packages/services/src/continuing-education/continuingEducationService.ts";
import { assertLoopbackProviderUrl } from "../packages/services/src/continuing-education/providerAdapters.ts";
import { findPatientIdentifiers } from "../packages/shared/src/continuing-education-records.ts";
import { startCeTestProvider } from "./fixtures/continuing-education-test-provider.mjs";

const PATIENT_NOTE = "Case note: patient name: Alice Example, MRN: 99812345, DOB: 1960-02-03";

async function setup(t: TestContext) {
  const dataRoot = await mkdtemp(join(tmpdir(), "ce-row1525-"));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const provider = await startCeTestProvider();
  t.after(() => provider.stop());
  let clock = Date.parse("2026-10-18T10:00:00.000Z");
  const now = () => clock;
  const service = () => createContinuingEducationService({ dataRoot: () => dataRoot, now });
  return { dataRoot, provider, service, advance: (ms: number) => (clock += ms) };
}

async function recordWithEvidence(service: ReturnType<typeof createContinuingEducationService>) {
  const created = await service.createRecord({ question: "Which sepsis bundle elements apply in the first hour?", learningActivity: "Read the 2026 guideline summary and wrote a reflection." });
  const id = created.record.id;
  await service.saveEvidence({ recordId: id, evidence: { label: "Reflection", note: "Lactate, cultures, antibiotics and fluids within one hour.", sourceRevision: "notes@r3", approvedForSubmission: true, containsPatientInformation: false } });
  await service.saveEvidence({ recordId: id, evidence: { label: "Private draft", note: "Unfinished thoughts", sourceRevision: "notes@r1", approvedForSubmission: false, containsPatientInformation: false } });
  const flagged = await service.saveEvidence({ recordId: id, evidence: { label: "Ward case", note: PATIENT_NOTE, sourceRevision: "ward@r9", approvedForSubmission: true, containsPatientInformation: false } });
  return { id, flagged };
}

test("a local record needs no account, flags patient information and exports only the chosen evidence", async (t) => {
  const { service } = await setup(t);
  const ce = service();
  const { id, flagged } = await recordWithEvidence(ce);
  assert.deepEqual(flagged.flags.sort(), ["date of birth", "medical record number", "patient name"]);
  const ward = flagged.record.record.evidence.find((item) => item.label === "Ward case")!;
  assert.equal(ward.containsPatientInformation, true);
  assert.equal(ward.approvedForSubmission, false, "patient information is never selected for submission");
  assert.equal(ward.authorizedForExternalSubmission, false);
  const all = flagged.record.record.evidence.map((item) => item.id);
  const exported = await ce.exportRecord({ recordId: id, evidenceIds: all });
  const document = JSON.parse(exported.text);
  assert.equal(document.format, "orvlet.continuing-education.v1");
  assert.deepEqual(document.record.evidence.map((item: { label: string }) => item.label), ["Reflection", "Private draft"]);
  assert.equal(exported.omittedEvidenceCount, 1);
  assert.ok(!exported.text.includes("99812345") && !exported.text.includes("Alice Example"));
  const onlyOne = JSON.parse((await ce.exportRecord({ recordId: id, evidenceIds: [all[0]!] })).text);
  assert.deepEqual(onlyOne.record.evidence.map((item: { label: string }) => item.label), ["Reflection"]);
  assert.match(exported.fileName, /^continuing-education-which-sepsis-bundle.*\.json$/u);
});

test("providers: loopback only, never accredited, key pinned", async (t) => {
  const { service, provider } = await setup(t);
  const ce = service();
  assert.throws(() => assertLoopbackProviderUrl("https://ce.example.org"), /must run on this Mac/u);
  await assert.rejects(ce.addProvider({ baseUrl: "http://192.0.2.1:4000" }), /must run on this Mac/u);
  const added = await ce.addProvider({ baseUrl: provider.baseUrl });
  assert.equal(added.accredited, false);
  assert.equal(added.testOnly, true);
  assert.match(added.adapterLabel, /not accredited/u);
  assert.equal((await ce.addProvider({ baseUrl: provider.baseUrl })).id, added.id, "adding it again keeps the pin");
});

test("submission: reviewed payload only, offline pending, retry, duplicate, rejection, receipt, forged receipt, expiry, revocation and restart", async (t) => {
  const { service, provider, dataRoot, advance } = await setup(t);
  let ce = service();
  const { id } = await recordWithEvidence(ce);
  const { id: providerId } = await ce.addProvider({ baseUrl: provider.baseUrl });

  // The reviewed payload holds only the selected, patient-free evidence.
  const { payload } = await ce.previewSubmission({ recordId: id, providerId });
  assert.deepEqual(payload.evidence.map((item) => item.label), ["Reflection"]);
  assert.ok(!JSON.stringify(payload).includes("Unfinished") && !JSON.stringify(payload).includes("99812345"));

  // A change after the review makes the reviewed digest stale.
  await ce.editRecord({ recordId: id, learningActivity: "Read the 2026 guideline summary, wrote a reflection and took the quiz." });
  await assert.rejects(ce.submit({ recordId: id, providerId, reviewedDigest: payload.digest }), /changed after you reviewed/u);
  const reviewed = (await ce.previewSubmission({ recordId: id, providerId })).payload;

  // Offline: the submission is queued and nothing retries on its own.
  await provider.stop();
  const offline = await ce.submit({ recordId: id, providerId, reviewedDigest: reviewed.digest });
  assert.equal(offline.outcome, "pending");
  assert.equal(offline.record.record.state, "pending");
  assert.match(offline.record.record.submissions.at(-1)!.lastError ?? "", /not reachable/u);
  await assert.rejects(ce.editRecord({ recordId: id, question: "Changed?" }), /cannot be edited/u);

  // Restart while pending: a new service on the same file sees the queued submission.
  ce = service();
  assert.equal((await ce.getState()).records[0]!.record.state, "pending");
  await provider.start();
  assert.equal(provider.received.length, 0, "nothing reached the provider while it was offline");
  const sent = await ce.retryPending({ recordId: id });
  assert.equal(sent.outcome, "submitted");
  assert.equal(provider.received.length, 1);
  assert.deepEqual(provider.received[0].payload, reviewed, "exactly the reviewed payload was sent");
  assert.ok(!JSON.stringify(provider.received).includes("Alice Example"));

  // Not decided yet; then a forged receipt is refused; then a real one confirms.
  assert.equal((await ce.refreshStatus({ recordId: id })).outcome, "unchanged");
  provider.decide({ dedupeKey: reviewed.dedupeKey, decision: "accept", creditAmount: 1.5, expiresAt: "2026-12-31T00:00:00.000Z", forge: true });
  const forged = await ce.refreshStatus({ recordId: id });
  assert.equal(forged.outcome, "refused");
  assert.equal(forged.record.record.credit, null);
  provider.decide({ dedupeKey: reviewed.dedupeKey, decision: "accept", creditAmount: 1.5, expiresAt: "2026-12-31T00:00:00.000Z" });
  const confirmed = await ce.refreshStatus({ recordId: id });
  assert.equal(confirmed.outcome, "confirmed");
  assert.equal(confirmed.record.record.credit?.amount, 1.5);
  assert.equal(confirmed.record.creditStatus, "active");
  assert.match(confirmed.message, /test credit, not accredited/u);
  assert.equal((await ce.refreshStatus({ recordId: id })).outcome, "unchanged", "the same receipt is recorded once");

  // Expiry is read-time; after a restart the expired credit still reads expired.
  advance(90 * 24 * 3600 * 1000);
  ce = service();
  assert.equal((await ce.getState()).records[0]!.creditStatus, "expired");

  // Revocation keeps the original credit and history.
  provider.revoke({ dedupeKey: reviewed.dedupeKey, reason: "Activity not eligible." });
  const revoked = await ce.refreshStatus({ recordId: id });
  assert.equal(revoked.outcome, "revoked");
  assert.equal(revoked.record.record.credit?.amount, 1.5);
  assert.ok(revoked.record.record.credit?.revokedAt);
  assert.deepEqual(revoked.record.record.history.map((entry) => entry.to), ["draft", "pending", "submitted", "confirmed", "revoked"]);

  const onDisk = JSON.parse(await readFile(join(dataRoot, "continuing-education", "records.json"), "utf8"));
  assert.equal(onDisk.records[0].state, "revoked");
  assert.equal(onDisk.providers[0].accredited, false);
});

test("rejection, duplicate refusal, idempotent provider duplicate after a lost answer, and cancel", async (t) => {
  const { service, provider } = await setup(t);
  const ce = service();
  const { id } = await recordWithEvidence(ce);
  const { id: providerId } = await ce.addProvider({ baseUrl: provider.baseUrl });
  const first = (await ce.previewSubmission({ recordId: id, providerId })).payload;

  // Refused on arrival.
  provider.refuseNext("Missing a learning objective.");
  const refused = await ce.submit({ recordId: id, providerId, reviewedDigest: first.digest });
  assert.equal(refused.outcome, "rejected");
  assert.equal(refused.record.record.state, "rejected");
  // The identical payload is a duplicate of the rejected one.
  await assert.rejects(ce.submit({ recordId: id, providerId, reviewedDigest: first.digest }), /already submitted/u);

  // Edit, resubmit; the provider rejects after review.
  await ce.editRecord({ recordId: id, learningActivity: "Objective: apply the one-hour bundle. Read the guideline and wrote a reflection." });
  const second = (await ce.previewSubmission({ recordId: id, providerId })).payload;
  assert.notEqual(second.dedupeKey, first.dedupeKey);
  assert.equal((await ce.submit({ recordId: id, providerId, reviewedDigest: second.digest })).outcome, "submitted");
  provider.decide({ dedupeKey: second.dedupeKey, decision: "reject", reason: "Not an accredited activity type." });
  const rejected = await ce.refreshStatus({ recordId: id });
  assert.equal(rejected.outcome, "rejected");
  assert.match(rejected.record.record.submissions.at(-1)!.rejectionReason ?? "", /accredited activity type/u);

  // A provider that received a payload whose answer was lost acknowledges a retry idempotently.
  await ce.editRecord({ recordId: id, question: "Which sepsis bundle elements apply in the first hour (adults)?" });
  const third = (await ce.previewSubmission({ recordId: id, providerId })).payload;
  await provider.stop();
  assert.equal((await ce.submit({ recordId: id, providerId, reviewedDigest: third.digest })).outcome, "pending");
  await provider.start();
  // Simulate "received but the answer never arrived": deliver it directly to the provider first.
  await fetch(`${provider.baseUrl}/submissions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ payload: third }) });
  const retried = await ce.retryPending({ recordId: id });
  assert.equal(retried.outcome, "submitted");
  assert.match(retried.message, /already had this submission/u);
  assert.equal(provider.submissions.size, 2, "the provider holds one entry per distinct payload it accepted");

  // Cancel a queued submission.
  const other = await ce.createRecord({ question: "Q2", learningActivity: "Watched a lecture." });
  await ce.saveEvidence({ recordId: other.record.id, evidence: { label: "Certificate of attendance", sourceRevision: "pdf@1", approvedForSubmission: true, containsPatientInformation: false } });
  const payload2 = (await ce.previewSubmission({ recordId: other.record.id, providerId })).payload;
  await provider.stop();
  await ce.submit({ recordId: other.record.id, providerId, reviewedDigest: payload2.digest });
  const cancelled = await ce.cancelPending({ recordId: other.record.id });
  assert.equal(cancelled.record.state, "draft");
  assert.equal(cancelled.record.submissions.at(-1)!.status, "cancelled");
  await assert.rejects(ce.retryPending({ recordId: other.record.id }), /no queued submission/u);
});

test("patient information in the question blocks submission; a damaged file fails closed", async (t) => {
  const { service, provider, dataRoot } = await setup(t);
  const ce = service();
  const { id: providerId } = await ce.addProvider({ baseUrl: provider.baseUrl });
  const created = await ce.createRecord({ question: "Patient Mr. Example (DOB 1960-02-03) asked about dosing", learningActivity: "Looked it up." });
  await ce.saveEvidence({ recordId: created.record.id, evidence: { label: "Reference", sourceRevision: "r1", approvedForSubmission: true, containsPatientInformation: false } });
  assert.deepEqual((await ce.getState()).records[0]!.textFlags.sort(), ["date of birth", "patient name"]);
  await assert.rejects(ce.previewSubmission({ recordId: created.record.id, providerId }), /patient information/u);
  assert.deepEqual(findPatientIdentifiers("Completed the Patient Safety Course module 3"), [], "course names are not patient names");

  const file = join(dataRoot, "continuing-education", "records.json");
  await writeFile(file, "{ not json");
  await assert.rejects(service().getState(), /damaged/u);
  await assert.rejects(service().createRecord({ question: "Q", learningActivity: "A" }), /damaged/u);
  assert.equal(await readFile(file, "utf8"), "{ not json", "the damaged file is not overwritten");
});

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/services/test/encounterReview.row1535.test.ts
// Encounter reviews on the Local Host (specs/encounter-review.md, row 1535) against an in-process
// read-only FHIR stub on 127.0.0.1: the GET-only connector, explicit selection, cross-patient
// isolation, revision-bound decisions and stale quarantine, concurrent and duplicate runs,
// cancellation, revocation, offline failure, Work offline, project isolation and damaged files.
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createEncounterReviewService, type EncounterReviewHooks } from "../src/encounter-review/encounterReviewService.js";
import { startFhirStub, type FhirStub } from "./fixtures/encounter-review/fhirStubServer.js";
import { NOTE_A1_V2, syntheticResources } from "./fixtures/encounter-review/syntheticRecords.js";

const here = dirname(fileURLToPath(import.meta.url));
const GUIDELINE = join(here, "fixtures/encounter-review/synthetic-htn-guideline.json");

interface Setup {
  root: string;
  project: string;
  stub: FhirStub;
  service: ReturnType<typeof createEncounterReviewService>;
  connectorId: string;
  offline: { value: boolean };
  hooks: EncounterReviewHooks;
}

async function withSetup(run: (setup: Setup) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-encounter-"));
  const project = join(root, "project");
  await mkdir(join(project, "guidelines"), { recursive: true });
  await copyFile(GUIDELINE, join(project, "guidelines", "htn.json"));
  const stub = await startFhirStub(syntheticResources());
  const offline = { value: false };
  const hooks: EncounterReviewHooks = {};
  let clock = 1_000_000;
  const service = createEncounterReviewService({
    dataRoot: () => join(root, "data"),
    fetch: globalThis.fetch,
    isOffline: async () => offline.value,
    now: () => (clock += 10),
    requestTimeoutMs: 3_000,
    hooks: { afterRead: (id, signal) => hooks.afterRead?.(id, signal) ?? Promise.resolve() },
  });
  try {
    const connectors = await service.addConnector({ title: "Synthetic FHIR", baseUrl: `${stub.baseUrl}/` });
    await run({ root, project, stub, service, connectorId: connectors[0]!.id, offline, hooks });
  } finally {
    await stub.close();
    await rm(root, { recursive: true, force: true });
  }
}

const startA = (setup: Setup, overrides: Partial<Parameters<Setup["service"]["startReview"]>[0]> = {}) =>
  setup.service.startReview({
    workspacePath: setup.project,
    connectorId: setup.connectorId,
    patientId: "syn-a",
    encounterId: "enc-a1",
    noteRefs: ["DocumentReference/note-a1"],
    guidelinePath: "guidelines/htn.json",
    checkpointId: "pre-sign",
    ...overrides,
  });

const settled = (setup: Setup, reviewId: string) => setup.service.getReview({ workspacePath: setup.project, reviewId, waitMs: 10_000 });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

/** Holds the next run after it read the record until the test acts (or the run is aborted). */
function holdNextRun(setup: Setup): { reached: Promise<void>; release: () => void } {
  const reached = deferred();
  const gate = deferred();
  setup.hooks.afterRead = async (_id, signal) => {
    setup.hooks.afterRead = undefined;
    reached.resolve();
    await Promise.race([gate.promise, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
  };
  return { reached: reached.promise, release: gate.resolve };
}

test("connector: base URL validation, GET only, explicit encounter with notes listed without bodies and foreign resources excluded", async () => {
  await withSetup(async (setup) => {
    await assert.rejects(setup.service.addConnector({ title: "Bad", baseUrl: "ftp://example.org" }), /http:\/\/ or https:\/\//u);
    await assert.rejects(setup.service.addConnector({ title: "Bad", baseUrl: "https://user:pw@example.org/fhir" }), /user name or password/u);
    await assert.rejects(setup.service.addConnector({ title: "Dup", baseUrl: setup.stub.baseUrl }), /already a connector/u);
    const selection = await setup.service.loadEncounter({ connectorId: setup.connectorId, patientId: "syn-a", encounterId: "enc-a1" });
    assert.equal(selection.patient.display, "Avery Synthetic");
    assert.equal(selection.encounter.versionId, "1");
    assert.deepEqual(selection.notes.map((note) => note.reference), ["DocumentReference/note-a1"]);
    assert.deepEqual(selection.excluded, [{ reference: "DocumentReference/note-x", reason: "names another patient" }]);
    assert.ok(setup.stub.urls.some((url) => url.includes("_elements=")), "notes are listed with _elements");
    await assert.rejects(setup.service.loadEncounter({ connectorId: setup.connectorId, patientId: "syn-b", encounterId: "enc-a1" }), /does not belong to Patient\/syn-b/u);
    await assert.rejects(setup.service.loadEncounter({ connectorId: setup.connectorId, patientId: "../x", encounterId: "enc-a1" }), /patient id/u);
    assert.ok(setup.stub.methods.length > 0 && setup.stub.methods.every((method) => method === "GET"));
  });
});

test("a review cites the exact revision, isolates the other patient's resources and records decisions bound to it", async () => {
  await withSetup(async (setup) => {
    const described = await setup.service.describeGuideline({ workspacePath: setup.project, path: "guidelines/htn.json" });
    assert.deepEqual([described.id, described.version], ["synthetic-htn-visit", "2026.1"]);
    assert.deepEqual(described.checkpoints.map((checkpoint) => [checkpoint.id, checkpoint.rules]), [["pre-sign", 5], ["after-sign", 3]]);
    await assert.rejects(setup.service.describeGuideline({ workspacePath: setup.project, path: "missing.json" }), /guideline JSON file inside this project/u);
    await assert.rejects(startA(setup, { noteRefs: [] }), /Select at least one note/u);
    await assert.rejects(startA(setup, { guidelinePath: "../outside.json" }), /guideline JSON file inside this project/u);
    await assert.rejects(startA(setup, { checkpointId: "discharge" }), /checkpoints/u);
    const { reviewId } = await startA(setup);
    const view = await settled(setup, reviewId);
    assert.equal(view.review.status, "complete");
    assert.equal(view.outcome, "concerns");
    assert.deepEqual(view.review.revision!.parts, [
      "DocumentReference/note-a1/_history/1",
      "Encounter/enc-a1/_history/1",
      "Guideline/synthetic-htn-visit/_history/2026.1#" + view.review.guideline.sha256.slice(0, 16),
      "Observation/bp-a1/_history/1",
      "Observation/wt-a1/_history/1",
    ]);
    assert.deepEqual(view.review.excluded, [{ reference: "Observation/bp-x", reason: "names another patient" }]);
    const range = view.review.findings.find((finding) => finding.ruleId === "sbp-range")!;
    assert.equal(range.outcome, "concern");
    assert.equal(range.evidence[0]!.reference, "Observation/bp-a1/_history/1");
    assert.match(range.message, /162 mm\[Hg\]/u);
    const serialized = await readFile(join(setup.root, "data", "encounter-review", `${reviewId}.json`), "utf8");
    assert.ok(!serialized.includes("201") && !serialized.includes("warfarin") && !serialized.includes("Blake"), "patient B never reaches A's review");
    assert.ok(!serialized.includes("home readings"), "full note bodies are not stored");
    assert.match(view.notice, /does not diagnose, prescribe, order treatment or change the record/u);

    const ref = { workspacePath: setup.project, reviewId };
    await assert.rejects(setup.service.decideFinding({ ...ref, findingId: range.id, action: "correct", revisionKey: view.review.revision!.key }), /Write the correction/u);
    await assert.rejects(setup.service.decideFinding({ ...ref, findingId: range.id, action: "acknowledge", revisionKey: "other" }), /another revision/u);
    const acknowledged = await setup.service.decideFinding({ ...ref, findingId: range.id, action: "acknowledge", revisionKey: view.review.revision!.key });
    assert.equal(acknowledged.current[range.id]!.action, "acknowledge");
    const corrected = await setup.service.decideFinding({ ...ref, findingId: range.id, action: "correct", text: "Repeat reading was 132 mm[Hg].", revisionKey: view.review.revision!.key });
    assert.equal(corrected.current[range.id]!.action, "correct");
    assert.equal(corrected.review.decisions.length, 2, "history is kept");
    const med = view.review.findings.find((finding) => finding.ruleId === "med-review")!;
    await assert.rejects(setup.service.decideFinding({ ...ref, findingId: med.id, action: "dismiss", revisionKey: view.review.revision!.key }), /reason for dismissing/u);
    const dismissed = await setup.service.decideFinding({ ...ref, findingId: med.id, action: "dismiss", text: "Matched the wording; fine.", revisionKey: view.review.revision!.key });
    assert.equal(dismissed.current[med.id]!.revisionKey, view.review.revision!.key);
    assert.ok(setup.stub.methods.every((method) => method === "GET"), "nothing was written to the record server");
  });
});

test("a new note version quarantines the review as stale and refuses its decisions; the new revision gets a fresh review", async () => {
  await withSetup(async (setup) => {
    const { reviewId } = await startA(setup);
    const view = await settled(setup, reviewId);
    const ref = { workspacePath: setup.project, reviewId };
    assert.equal((await setup.service.checkRevision(ref)).review.lastCheck!.result, "current");
    const note = syntheticResources().find((resource) => resource.id === "note-a1")!;
    setup.stub.put({ ...note, content: [{ attachment: { contentType: "text/plain", data: Buffer.from(NOTE_A1_V2).toString("base64") } }] });
    const finding = view.review.findings[0]!;
    await assert.rejects(setup.service.decideFinding({ ...ref, findingId: finding.id, action: "acknowledge", revisionKey: view.review.revision!.key }), /record changed.*note-a1 changed from version 1 to 2.*quarantined/u);
    const stale = await setup.service.getReview(ref);
    assert.equal(stale.review.quarantine!.reason, "stale");
    assert.equal(stale.actionable, false);
    assert.equal(stale.review.decisions.length, 0);
    await assert.rejects(setup.service.decideFinding({ ...ref, findingId: finding.id, action: "acknowledge", revisionKey: view.review.revision!.key }), /quarantined/u);
    const fresh = await settled(setup, (await startA(setup)).reviewId);
    assert.ok(!fresh.review.quarantine);
    assert.ok(fresh.review.revision!.parts.includes("DocumentReference/note-a1/_history/2"));
    assert.notEqual(fresh.review.revision!.key, view.review.revision!.key);
  });
});

test("duplicate results and concurrent edits are quarantined; a second run of the same encounter is refused", async () => {
  await withSetup(async (setup) => {
    const first = await settled(setup, (await startA(setup)).reviewId);
    const second = await settled(setup, (await startA(setup)).reviewId);
    assert.equal(second.review.quarantine!.reason, "duplicate");
    assert.equal(second.review.quarantine!.duplicateOf, first.review.id);
    assert.equal(second.actionable, false);

    const hold = holdNextRun(setup);
    const running = await startA(setup);
    await hold.reached;
    await assert.rejects(startA(setup), /already running/u);
    const observation = syntheticResources().find((resource) => resource.id === "bp-a1")!;
    setup.stub.put({ ...observation, valueQuantity: { value: 150, unit: "mm[Hg]", system: "http://unitsofmeasure.org", code: "mm[Hg]" } });
    hold.release();
    const edited = await settled(setup, running.reviewId);
    assert.equal(edited.review.status, "complete");
    assert.equal(edited.review.quarantine!.reason, "concurrent-edit");
    assert.match(edited.review.quarantine!.detail, /Observation\/bp-a1 changed from version 1 to 2/u);
  });
});

test("cancellation and revocation stop a running review without findings; revoked reviews withhold excerpts", async () => {
  await withSetup(async (setup) => {
    const completed = await settled(setup, (await startA(setup)).reviewId);
    const hold = holdNextRun(setup);
    const { reviewId } = await startA(setup);
    await hold.reached;
    const cancelled = await setup.service.cancelReview({ workspacePath: setup.project, reviewId });
    assert.equal(cancelled.review.status, "cancelled");
    assert.equal(cancelled.review.findings.length, 0);
    assert.equal(cancelled.outcome, undefined, "no outcome for a cancelled review");

    const hold2 = holdNextRun(setup);
    const revokedRun = await startA(setup, { checkpointId: "pre-sign" });
    await hold2.reached;
    await setup.service.setConnectorEnabled({ connectorId: setup.connectorId, enabled: false });
    const revoked = await settled(setup, revokedRun.reviewId);
    assert.equal(revoked.review.status, "revoked");
    assert.equal(revoked.review.findings.length, 0);
    const old = await setup.service.getReview({ workspacePath: setup.project, reviewId: completed.review.id });
    assert.equal(old.access, "revoked");
    assert.equal(old.actionable, false);
    assert.ok(old.review.findings.every((finding) => finding.evidence.every((entry) => entry.text === null)));
    const requestsBefore = setup.stub.methods.length;
    await assert.rejects(startA(setup), /revoked/u);
    await assert.rejects(setup.service.loadEncounter({ connectorId: setup.connectorId, patientId: "syn-a", encounterId: "enc-a1" }), /revoked/u);
    await assert.rejects(
      setup.service.decideFinding({ workspacePath: setup.project, reviewId: completed.review.id, findingId: completed.review.findings[0]!.id, action: "acknowledge", revisionKey: completed.review.revision!.key }),
      /revoked/u,
    );
    assert.equal(setup.stub.methods.length, requestsBefore, "no request after revocation");
    await setup.service.setConnectorEnabled({ connectorId: setup.connectorId, enabled: true });
    assert.ok((await setup.service.getReview({ workspacePath: setup.project, reviewId: completed.review.id })).review.findings.some((finding) => finding.evidence.some((entry) => entry.text)));
  });
});

test("checkpoint note status, Work offline and an unreachable server never produce findings", async () => {
  await withSetup(async (setup) => {
    const wrongStatus = await settled(setup, (await startA(setup, { checkpointId: "after-sign" })).reviewId);
    assert.equal(wrongStatus.review.status, "failed");
    assert.match(wrongStatus.review.failure!, /Checkpoint After signing reviews final or amended notes; DocumentReference\/note-a1 is preliminary/u);
    const crossNote = await settled(setup, (await startA(setup, { noteRefs: ["DocumentReference/note-b1"] })).reviewId);
    assert.equal(crossNote.review.status, "failed");
    assert.match(crossNote.review.failure!, /names another patient/u);

    const good = await settled(setup, (await startA(setup)).reviewId);
    setup.offline.value = true;
    const before = setup.stub.methods.length;
    await assert.rejects(startA(setup), /Work offline is on/u);
    await assert.rejects(setup.service.checkRevision({ workspacePath: setup.project, reviewId: good.review.id }), /Work offline is on/u);
    assert.equal(setup.stub.methods.length, before);
    setup.offline.value = false;

    await setup.stub.close();
    const unreachable = await settled(setup, (await startA(setup, { encounterId: "enc-a1", noteRefs: ["DocumentReference/note-a1"], checkpointId: "pre-sign" })).reviewId);
    assert.equal(unreachable.review.status, "failed");
    assert.match(unreachable.review.failure!, /could not be reached/u);
    assert.equal(unreachable.outcome, undefined);
    const check = await setup.service.checkRevision({ workspacePath: setup.project, reviewId: good.review.id });
    assert.equal(check.review.lastCheck!.result, "unreachable");
    assert.ok(!check.review.quarantine, "an unreachable server changes nothing");
    await assert.rejects(
      setup.service.decideFinding({ workspacePath: setup.project, reviewId: good.review.id, findingId: good.review.findings[0]!.id, action: "acknowledge", revisionKey: good.review.revision!.key }),
      /Could not confirm the encounter revision/u,
    );
  });
});

test("reviews belong to one project; a changed guideline quarantines; damaged files are kept and counted", async () => {
  await withSetup(async (setup) => {
    const { reviewId } = await startA(setup);
    const view = await settled(setup, reviewId);
    await assert.rejects(setup.service.getReview({ workspacePath: join(setup.root, "other"), reviewId }), /no such encounter review in this project/u);
    await assert.rejects(setup.service.listReviews({ workspacePath: setup.project, workspaceIdentity: `remote:ssh:box:22:me:${setup.project}` }), /project on this Mac/u);
    assert.equal((await setup.service.listReviews({ workspacePath: join(setup.root, "other") })).reviews.length, 0);
    const guideline = JSON.parse(await readFile(join(setup.project, "guidelines", "htn.json"), "utf8"));
    guideline.sections[0].text += " Edited.";
    await writeFile(join(setup.project, "guidelines", "htn.json"), JSON.stringify(guideline));
    const changed = await setup.service.checkRevision({ workspacePath: setup.project, reviewId });
    assert.equal(changed.review.quarantine!.reason, "guideline-changed");
    const damagedPath = join(setup.root, "data", "encounter-review", "review-0000000000000000.json");
    await writeFile(damagedPath, "{not json");
    const listed = await setup.service.listReviews({ workspacePath: setup.project });
    assert.equal(listed.damaged, 1);
    assert.equal(listed.reviews[0]!.id, view.review.id);
    assert.equal(await readFile(damagedPath, "utf8"), "{not json");
    await setup.service.deleteReview({ workspacePath: setup.project, reviewId });
    assert.equal((await setup.service.listReviews({ workspacePath: setup.project })).reviews.length, 0);
  });
});

test("patient C: a Composition note and an incomparable unit make the review incomplete, never green", async () => {
  await withSetup(async (setup) => {
    const selection = await setup.service.loadEncounter({ connectorId: setup.connectorId, patientId: "syn-c", encounterId: "enc-c1" });
    assert.deepEqual(selection.notes.map((note) => [note.reference, note.docStatus]), [["Composition/comp-c1", "final"]]);
    const { reviewId } = await setup.service.startReview({
      workspacePath: setup.project,
      connectorId: setup.connectorId,
      patientId: "syn-c",
      encounterId: "enc-c1",
      noteRefs: ["Composition/comp-c1"],
      guidelinePath: "guidelines/htn.json",
      checkpointId: "after-sign",
    });
    const view = await settled(setup, reviewId);
    const byRule = Object.fromEntries(view.review.findings.map((finding) => [finding.ruleId, finding]));
    assert.equal(byRule["sbp-range"]!.outcome, "not-checked");
    assert.match(byRule["sbp-range"]!.message, /kPa/u);
    assert.equal(byRule["med-review"]!.outcome, "concern");
    assert.equal(view.outcome, "concerns");
    assert.match(view.outcomeSentence!, /could not run/u);
  });
});

test("two simultaneous starts for one encounter admit one; a review left running by an earlier Host is recorded as interrupted", async () => {
  await withSetup(async (setup) => {
    const hold = holdNextRun(setup);
    const results = await Promise.allSettled([startA(setup), startA(setup)]);
    assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
    const admitted = results.find((result) => result.status === "fulfilled") as PromiseFulfilledResult<{ reviewId: string }>;
    await hold.reached;
    const restarted = createEncounterReviewService({ dataRoot: () => join(setup.root, "data"), fetch: globalThis.fetch });
    const interrupted = await restarted.getReview({ workspacePath: setup.project, reviewId: admitted.value.reviewId });
    assert.equal(interrupted.review.status, "failed");
    assert.match(interrupted.review.failure!, /interrupted/u);
    hold.release();
    const after = await settled(setup, admitted.value.reviewId);
    assert.equal(after.review.status, "failed", "the earlier run cannot overwrite the recorded interruption");
    assert.equal(after.review.findings.length, 0);
  });
});

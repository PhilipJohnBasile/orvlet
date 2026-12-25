// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Integration test against a real HAPI FHIR R4 server (specs/encounter-review.md, "Acceptance").
// Run through `node scripts/verify-encounter-review-hapi.mjs`, which starts `hapiproject/hapi` in a
// container published on 127.0.0.1 only, sets ORVLET_TEST_HAPI_BASE and ORVLET_TEST_HAPI_CONTAINER,
// and removes the container afterwards. Without those variables every test is skipped.
// The harness (not Orvlet) loads the synthetic transaction and PUTs new versions; Orvlet only GETs.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createEncounterReviewService, type EncounterReviewHooks } from "../src/encounter-review/encounterReviewService.js";
import { NOTE_A1_V2, syntheticResources, syntheticTransaction, type SyntheticResource } from "./fixtures/encounter-review/syntheticRecords.js";

const BASE = process.env.ORVLET_TEST_HAPI_BASE;
const CONTAINER = process.env.ORVLET_TEST_HAPI_CONTAINER;
const skip = !BASE || !CONTAINER ? "set ORVLET_TEST_HAPI_BASE and ORVLET_TEST_HAPI_CONTAINER (scripts/verify-encounter-review-hapi.mjs)" : false;
const here = dirname(fileURLToPath(import.meta.url));

/** Every request Orvlet's connector sent, by method. */
const orvletMethods: string[] = [];
const recordingFetch: typeof fetch = (input, init) => {
  orvletMethods.push(init?.method ?? "GET");
  return fetch(input, init);
};

async function harnessPut(resource: SyntheticResource): Promise<void> {
  const response = await fetch(`${BASE}/${resource.resourceType}/${resource.id}`, { method: "PUT", headers: { "content-type": "application/fhir+json" }, body: JSON.stringify(resource) });
  assert.ok(response.ok, `harness PUT ${resource.resourceType}/${resource.id}: ${response.status}`);
}

let root = "";
let project = "";
let connectorId = "";
const hooks: EncounterReviewHooks = {};
let service: ReturnType<typeof createEncounterReviewService>;

before(async () => {
  if (skip) return;
  const loaded = await fetch(BASE!, { method: "POST", headers: { "content-type": "application/fhir+json" }, body: JSON.stringify(syntheticTransaction()) });
  assert.equal(loaded.status, 200, "synthetic transaction loaded");
  root = await mkdtemp(join(tmpdir(), "orvlet-hapi-"));
  project = join(root, "project");
  await mkdir(join(project, "guidelines"), { recursive: true });
  await copyFile(join(here, "fixtures/encounter-review/synthetic-htn-guideline.json"), join(project, "guidelines", "htn.json"));
  service = createEncounterReviewService({
    dataRoot: () => join(root, "data"),
    fetch: recordingFetch,
    requestTimeoutMs: 5_000,
    hooks: { afterRead: (id, signal) => hooks.afterRead?.(id, signal) ?? Promise.resolve() },
  });
  connectorId = (await service.addConnector({ title: "HAPI synthetic", baseUrl: BASE! }))[0]!.id;
});

after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

const startA = (overrides: Record<string, unknown> = {}) =>
  service.startReview({ workspacePath: project, connectorId, patientId: "syn-a", encounterId: "enc-a1", noteRefs: ["DocumentReference/note-a1"], guidelinePath: "guidelines/htn.json", checkpointId: "pre-sign", ...overrides });
const settled = (reviewId: string) => service.getReview({ workspacePath: project, reviewId, waitMs: 25_000 });

function holdNextRun(): { reached: Promise<void>; release: () => void } {
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  hooks.afterRead = async (_id, signal) => {
    hooks.afterRead = undefined;
    reach();
    await Promise.race([gate, new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))]);
  };
  return { reached, release };
}

test("HAPI: selection lists A's note and excludes patient B's note filed against A's encounter", { skip }, async () => {
  const selection = await service.loadEncounter({ connectorId, patientId: "syn-a", encounterId: "enc-a1" });
  assert.equal(selection.patient.display, "Avery Synthetic");
  assert.deepEqual(selection.notes.map((note) => note.reference), ["DocumentReference/note-a1"]);
  assert.deepEqual(selection.excluded, [{ reference: "DocumentReference/note-x", reason: "names another patient" }]);
  await assert.rejects(service.loadEncounter({ connectorId, patientId: "syn-b", encounterId: "enc-a1" }), /does not belong to Patient\/syn-b/u);
});

test("HAPI: review of A cites versioned resources, excludes B's reading, and decisions bind to the revision; a PUT of a new note version quarantines it", { skip }, async () => {
  const view = await settled((await startA()).reviewId);
  assert.equal(view.review.status, "complete");
  assert.ok(!view.review.quarantine, JSON.stringify(view.review.quarantine));
  assert.equal(view.outcome, "concerns");
  assert.deepEqual(view.review.excluded, [{ reference: "Observation/bp-x", reason: "names another patient" }]);
  const range = view.review.findings.find((finding) => finding.ruleId === "sbp-range")!;
  assert.equal(range.outcome, "concern");
  assert.match(range.evidence[0]!.reference, /^Observation\/bp-a1\/_history\/\d+$/u);
  const weight = view.review.findings.find((finding) => finding.ruleId === "weight-recorded")!;
  assert.match(weight.message, /79\.8 kg \(converted from 176 \[lb_av\]\)/u);
  const stored = await readFile(join(root, "data", "encounter-review", `${view.review.id}.json`), "utf8");
  assert.ok(!stored.includes("Blake") && !stored.includes("warfarin") && !stored.includes("201 mm"), "patient B never reaches A's review");

  const ref = { workspacePath: project, reviewId: view.review.id };
  const key = view.review.revision!.key;
  const acknowledged = await service.decideFinding({ ...ref, findingId: range.id, action: "acknowledge", revisionKey: key });
  assert.equal(acknowledged.current[range.id]!.revisionKey, key);
  const noteVersion = view.review.revision!.parts.find((part) => part.startsWith("DocumentReference/note-a1/"))!;

  const note = syntheticResources().find((resource) => resource.id === "note-a1")!;
  await harnessPut({ ...note, content: [{ attachment: { contentType: "text/plain", data: Buffer.from(NOTE_A1_V2).toString("base64") } }] });
  const stale = await service.checkRevision(ref);
  assert.equal(stale.review.quarantine!.reason, "stale");
  assert.match(stale.review.quarantine!.detail, /DocumentReference\/note-a1 changed from version \d+ to \d+/u);
  assert.equal(stale.actionable, false);
  await assert.rejects(service.decideFinding({ ...ref, findingId: range.id, action: "dismiss", text: "Old", revisionKey: key }), /quarantined/u);
  const fresh = await settled((await startA()).reviewId);
  assert.ok(!fresh.review.quarantine);
  assert.ok(!fresh.review.revision!.parts.includes(noteVersion), "the new review binds to the new note version");
});

test("HAPI: an observation edited while the review runs quarantines the result as a concurrent edit; a repeat is a duplicate", { skip }, async () => {
  const baseline = await settled((await startA()).reviewId);
  const duplicate = await settled((await startA()).reviewId);
  assert.equal(duplicate.review.quarantine?.reason, "duplicate", `baseline ${baseline.review.quarantine?.reason ?? "none"}`);
  const hold = holdNextRun();
  const { reviewId } = await startA();
  await hold.reached;
  const observation = syntheticResources().find((resource) => resource.id === "bp-a1")!;
  await harnessPut({ ...observation, valueQuantity: { value: 158, unit: "mm[Hg]", system: "http://unitsofmeasure.org", code: "mm[Hg]" } });
  hold.release();
  const edited = await settled(reviewId);
  assert.equal(edited.review.quarantine?.reason, "concurrent-edit");
});

test("HAPI: cancellation and revocation mid-review stop the run without findings", { skip }, async () => {
  const hold = holdNextRun();
  const cancelledRun = await startA();
  await hold.reached;
  const cancelled = await service.cancelReview({ workspacePath: project, reviewId: cancelledRun.reviewId });
  assert.equal(cancelled.review.status, "cancelled");
  assert.equal(cancelled.review.findings.length, 0);

  const hold2 = holdNextRun();
  const revokedRun = await startA();
  await hold2.reached;
  await service.setConnectorEnabled({ connectorId, enabled: false });
  const revoked = await settled(revokedRun.reviewId);
  assert.equal(revoked.review.status, "revoked");
  assert.equal(revoked.review.findings.length, 0);
  const sent = orvletMethods.length;
  await assert.rejects(startA(), /revoked/u);
  assert.equal(orvletMethods.length, sent, "nothing is requested after revocation");
  await service.setConnectorEnabled({ connectorId, enabled: true });
});

test("HAPI: with the server stopped, a review fails without findings and decisions are refused", { skip }, async () => {
  const good = await settled((await startA({ checkpointId: "pre-sign" })).reviewId);
  await promisify(execFile)("docker", ["stop", "-t", "2", CONTAINER!], { env: process.env });
  const failed = await settled((await startA()).reviewId);
  assert.equal(failed.review.status, "failed");
  assert.match(failed.review.failure!, /could not be reached|did not answer/u);
  assert.equal(failed.outcome, undefined);
  const check = await service.checkRevision({ workspacePath: project, reviewId: good.review.id });
  assert.equal(check.review.lastCheck!.result, "unreachable");
  assert.ok(!good.review.quarantine, "the first review of the edited revision is not quarantined");
  await assert.rejects(
    service.decideFinding({ workspacePath: project, reviewId: good.review.id, findingId: good.review.findings[0]!.id, action: "acknowledge", revisionKey: good.review.revision!.key }),
    /Could not confirm the encounter revision/u,
  );
  assert.equal((await service.getReview({ workspacePath: project, reviewId: good.review.id })).review.decisions.length, 0);
  assert.ok(orvletMethods.length > 0 && orvletMethods.every((method) => method === "GET"), `Orvlet sent only GET (${orvletMethods.length} requests)`);
});

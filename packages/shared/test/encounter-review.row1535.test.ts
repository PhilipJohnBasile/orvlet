// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/shared/test/encounter-review.row1535.test.ts
// Encounter reviews (specs/encounter-review.md, row 1535): the guideline format, UCUM units, the
// timing window, every rule kind and outcome, the uncertainty reasons and an overall outcome that is
// never a green safety result.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  convertUnit,
  GuidelineFormatError,
  observationCodesAtCheckpoint,
  parseGuideline,
  reviewEncounter,
  reviewOutcome,
  reviewOutcomeSentence,
  revisionDifference,
  currentDecisions,
  timingWindow,
  type EncounterSnapshot,
} from "../src/encounter-review.js";

const here = dirname(fileURLToPath(import.meta.url));
const GUIDELINE_TEXT = readFileSync(join(here, "../../services/test/fixtures/encounter-review/synthetic-htn-guideline.json"), "utf8");
const guideline = parseGuideline(GUIDELINE_TEXT);

function snapshot(overrides: Partial<EncounterSnapshot> = {}): EncounterSnapshot {
  return {
    patient: { reference: "Patient/syn-a", display: "Avery Synthetic" },
    encounter: { reference: "Encounter/enc-a1", start: "2026-10-01T09:00:00Z", end: "2026-10-01T10:00:00Z", status: "in-progress" },
    notes: [
      {
        reference: "DocumentReference/note-a1/_history/1",
        title: "Progress note",
        docStatus: "preliminary",
        text: "Follow-up for hypertension. Medications reviewed with the patient. Started on amlodipine 5 mg. Allergies: none known.",
      },
    ],
    observations: [
      { reference: "Observation/bp-a1/_history/1", codes: [{ system: "http://loinc.org", code: "8480-6" }], display: "Systolic blood pressure", status: "final", value: 128, unit: "mm[Hg]", effective: "2026-10-01T09:10:00Z" },
      { reference: "Observation/wt-a1/_history/1", codes: [{ system: "http://loinc.org", code: "29463-7" }], display: "Body weight", status: "final", value: 176, unit: "[lb_av]", effective: "2026-10-01T09:05:00Z" },
    ],
    ...overrides,
  };
}

const byRule = (findings: ReturnType<typeof reviewEncounter>) => Object.fromEntries(findings.map((finding) => [finding.ruleId, finding]));

test("guideline validation names the problem and refuses unknown sections, checkpoints, units and fields", () => {
  const raw = JSON.parse(GUIDELINE_TEXT);
  const variants: Array<[string, (value: typeof raw) => void, RegExp]> = [
    ["unknown section", (value) => (value.rules[0].section = "9.9"), /cites section 9\.9/u],
    ["unknown checkpoint", (value) => (value.rules[0].checkpoints = ["discharge"]), /checkpoint discharge/u],
    ["unknown unit", (value) => (value.rules[1].unit = "furlongs"), /unit furlongs/u],
    ["unknown field", (value) => (value.rules[0].order = "repeat test"), /rules\.0/u],
    ["duplicate rule", (value) => value.rules.push({ ...value.rules[0] }), /appears twice/u],
    ["range without bounds", (value) => delete value.rules[1].high, /needs low, high or both/u],
    ["wrong format", (value) => (value.format = "other/1"), /format/u],
  ];
  for (const [name, mutate, message] of variants) {
    const copy = JSON.parse(GUIDELINE_TEXT);
    mutate(copy);
    assert.throws(() => parseGuideline(JSON.stringify(copy)), (error: unknown) => error instanceof GuidelineFormatError && message.test(error.message), name);
  }
  assert.throws(() => parseGuideline("{"), /not valid JSON/u);
  assert.equal(guideline.id, "synthetic-htn-visit");
  assert.equal(guideline.version, "2026.1");
});

test("a checkpoint runs only its rules and asks only for their observation codes", () => {
  assert.deepEqual(
    observationCodesAtCheckpoint(guideline, "after-sign").map((code) => code.code),
    ["8480-6"],
  );
  assert.deepEqual(observationCodesAtCheckpoint(guideline, "pre-sign").map((code) => code.code).sort(), ["29463-7", "8480-6"]);
  assert.deepEqual(reviewEncounter(snapshot(), guideline, "after-sign").map((finding) => finding.ruleId), ["sbp-recorded", "sbp-range", "med-review"]);
  assert.throws(() => reviewEncounter(snapshot(), guideline, "discharge"), /no checkpoint discharge/u);
});

test("units convert only within a dimension", () => {
  assert.equal(convertUnit(176, "[lb_av]", "kg")!.toFixed(2), "79.83");
  assert.equal(convertUnit(98.6, "[degF]", "Cel")!.toFixed(1), "37.0");
  assert.equal(convertUnit(120, "mmHg", "mm[Hg]"), 120);
  assert.equal(convertUnit(5.5, "mmol/L", "mg/dL"), null);
  assert.equal(convertUnit(1, undefined, "kg"), null);
});

test("timing window from the encounter period, narrowed by the rule", () => {
  const window = timingWindow({ reference: "Encounter/x", start: "2026-10-01T09:00:00Z", end: "2026-10-01T15:00:00Z" }, 120);
  assert.ok(!("reason" in window));
  assert.equal(new Date(window.end).toISOString(), "2026-10-01T11:00:00.000Z");
  const open = timingWindow({ reference: "Encounter/x", start: "2026-10-01T09:00:00Z" });
  assert.ok(!("reason" in open) && open.end - open.start === 24 * 3_600_000);
  const unknown = timingWindow({ reference: "Encounter/x" });
  assert.ok("reason" in unknown && /no start time/u.test(unknown.reason));
});

test("a complete, in-range record finds no concerns, cites every finding and is still not a safety result", () => {
  const findings = reviewEncounter(snapshot(), guideline, "pre-sign");
  const rules = byRule(findings);
  assert.equal(rules["sbp-recorded"]!.outcome, "met");
  assert.equal(rules["sbp-range"]!.outcome, "met");
  assert.match(rules["weight-recorded"]!.message, /79\.8 kg \(converted from 176 \[lb_av\]\)/u);
  assert.equal(rules["med-review"]!.outcome, "met");
  assert.equal(rules["allergy-with-new-med"]!.outcome, "met");
  for (const finding of findings) {
    assert.equal(finding.guideline.id, "synthetic-htn-visit");
    assert.equal(finding.guideline.version, "2026.1");
    assert.ok(finding.guideline.sectionTitle && finding.guideline.excerpt);
    assert.ok(finding.evidence.every((entry) => /\/_history\/\d+/u.test(entry.reference)));
  }
  assert.equal(rules["sbp-range"]!.evidence[0]!.reference, "Observation/bp-a1/_history/1");
  assert.equal(rules["med-review"]!.uncertainty.level, "moderate");
  assert.ok(rules["med-review"]!.uncertainty.reasons.some((reason) => /wording only/u.test(reason)));
  assert.equal(reviewOutcome(findings), "no-concerns-found");
  assert.match(reviewOutcomeSentence(findings), /not a safety assessment/u);
});

test("an out-of-range value is a concern with the guideline advice; near the threshold is uncertain", () => {
  const high = snapshot({
    observations: [{ reference: "Observation/bp-a1/_history/2", codes: [{ system: "http://loinc.org", code: "8480-6" }], display: "Systolic blood pressure", status: "final", value: 162, unit: "mm[Hg]", effective: "2026-10-01T09:10:00Z" }],
  });
  const range = byRule(reviewEncounter(high, guideline, "after-sign"))["sbp-range"]!;
  assert.equal(range.outcome, "concern");
  assert.match(range.message, /162 mm\[Hg\].*outside the guideline range at most 140 mm\[Hg\]/u);
  assert.match(range.advice!, /clinician's attention/u);
  assert.equal(range.uncertainty.level, "low");
  const near = snapshot({
    observations: [{ reference: "Observation/bp-a1/_history/3", codes: [{ system: "http://loinc.org", code: "8480-6" }], display: "Systolic blood pressure", status: "preliminary", value: 138, unit: "mm[Hg]", effective: "2026-10-01T09:10:00Z" }],
  });
  const nearFinding = byRule(reviewEncounter(near, guideline, "after-sign"))["sbp-range"]!;
  assert.equal(nearFinding.outcome, "met");
  assert.equal(nearFinding.uncertainty.level, "moderate");
  assert.ok(nearFinding.uncertainty.reasons.some((reason) => /within 5 %/u.test(reason)));
  assert.ok(nearFinding.uncertainty.reasons.some((reason) => /preliminary/u.test(reason)));
});

test("missing, mistimed, untimed and unconvertible observations are concerns or not-checked, never green", () => {
  const missing = byRule(reviewEncounter(snapshot({ observations: [] }), guideline, "pre-sign"));
  assert.equal(missing["sbp-recorded"]!.outcome, "concern");
  assert.equal(missing["sbp-range"]!.outcome, "not-checked");
  assert.equal(missing["weight-recorded"]!.outcome, "not-checked");
  const late = byRule(
    reviewEncounter(
      snapshot({ observations: [{ reference: "Observation/bp/_history/1", codes: [{ system: "http://loinc.org", code: "8480-6" }], display: "Systolic blood pressure", status: "final", value: 120, unit: "mm[Hg]", effective: "2026-10-01T11:30:00Z" }] }),
      guideline,
      "after-sign",
    ),
  );
  assert.equal(late["sbp-recorded"]!.outcome, "concern");
  assert.ok(late["sbp-recorded"]!.uncertainty.reasons.some((reason) => /outside the timing window/u.test(reason)));
  const untimed = byRule(
    reviewEncounter(snapshot({ observations: [{ reference: "Observation/bp/_history/1", codes: [{ system: "http://loinc.org", code: "8480-6" }], display: "Systolic blood pressure", value: 120, unit: "mm[Hg]" }] }), guideline, "after-sign"),
  );
  assert.equal(untimed["sbp-range"]!.outcome, "not-checked");
  assert.ok(untimed["sbp-range"]!.uncertainty.reasons.some((reason) => /no time/u.test(reason)));
  const wrongUnit = byRule(
    reviewEncounter(
      snapshot({ observations: [{ reference: "Observation/bp/_history/1", codes: [{ system: "http://loinc.org", code: "8480-6" }], display: "Systolic blood pressure", status: "final", value: 16, unit: "kPa", effective: "2026-10-01T09:10:00Z" }] }),
      guideline,
      "after-sign",
    ),
  );
  assert.equal(wrongUnit["sbp-range"]!.outcome, "not-checked");
  assert.match(wrongUnit["sbp-range"]!.message, /kPa, which cannot be compared with mm\[Hg\]/u);
  const noStart = reviewEncounter(snapshot({ encounter: { reference: "Encounter/enc-a1" } }), guideline, "after-sign");
  assert.equal(byRule(noStart)["sbp-recorded"]!.outcome, "not-checked");
  assert.equal(reviewOutcome(noStart), "incomplete");
  assert.equal(reviewOutcome([]), "incomplete");
  assert.match(reviewOutcomeSentence([]), /No check ran/u);
});

test("disagreeing readings use the latest and say so", () => {
  const findings = byRule(
    reviewEncounter(
      snapshot({
        observations: [
          { reference: "Observation/bp1/_history/1", codes: [{ system: "http://loinc.org", code: "8480-6" }], display: "Systolic blood pressure", status: "final", value: 165, unit: "mm[Hg]", effective: "2026-10-01T09:05:00Z" },
          { reference: "Observation/bp2/_history/1", codes: [{ system: "http://loinc.org", code: "8480-6" }], display: "Systolic blood pressure", status: "final", value: 126, unit: "mm[Hg]", effective: "2026-10-01T09:40:00Z" },
        ],
      }),
      guideline,
      "after-sign",
    ),
  );
  assert.equal(findings["sbp-range"]!.outcome, "met");
  assert.equal(findings["sbp-range"]!.evidence[0]!.reference, "Observation/bp2/_history/1");
  assert.ok(findings["sbp-range"]!.uncertainty.reasons.some((reason) => /disagree/u.test(reason)));
});

test("note rules: missing documentation, negation, conditional requirement and unreadable notes", () => {
  const noReview = byRule(reviewEncounter(snapshot({ notes: [{ reference: "DocumentReference/n/_history/1", title: "Note", text: "Started on lisinopril. Patient tolerating well." }] }), guideline, "pre-sign"));
  assert.equal(noReview["med-review"]!.outcome, "concern");
  assert.equal(noReview["allergy-with-new-med"]!.outcome, "concern");
  assert.equal(noReview["allergy-with-new-med"]!.evidence[0]!.reference, "DocumentReference/n/_history/1");
  assert.match(noReview["allergy-with-new-med"]!.evidence[0]!.text!, /Started on lisinopril/u);
  const negated = byRule(reviewEncounter(snapshot({ notes: [{ reference: "DocumentReference/n/_history/1", title: "Note", text: "No medication review today." }] }), guideline, "pre-sign"));
  assert.equal(negated["med-review"]!.outcome, "met");
  assert.equal(negated["med-review"]!.uncertainty.level, "high");
  const notApplicable = byRule(reviewEncounter(snapshot({ notes: [{ reference: "DocumentReference/n/_history/1", title: "Note", text: "Medications reviewed." }] }), guideline, "pre-sign"));
  assert.equal(notApplicable["allergy-with-new-med"]!.outcome, "not-applicable");
  const unreadable = reviewEncounter(snapshot({ notes: [{ reference: "DocumentReference/n/_history/1", title: "Scanned", text: null }] }), guideline, "pre-sign");
  assert.equal(byRule(unreadable)["med-review"]!.outcome, "not-checked");
  assert.ok(byRule(unreadable)["med-review"]!.uncertainty.reasons.some((reason) => /no inline text/u.test(reason)));
  assert.equal(reviewOutcome(unreadable), "incomplete");
});

test("only the selected snapshot is cited: resources outside it never appear", () => {
  const findings = reviewEncounter(snapshot(), guideline, "pre-sign");
  const cited = new Set(findings.flatMap((finding) => finding.evidence.map((entry) => entry.reference)));
  const allowed = new Set([...snapshot().notes.map((note) => note.reference), ...snapshot().observations.map((observation) => observation.reference)]);
  for (const reference of cited) assert.ok(allowed.has(reference), reference);
});

test("revision differences and the current decision per finding", () => {
  assert.deepEqual(revisionDifference(["Encounter/e/_history/1", "DocumentReference/n/_history/1"], ["Encounter/e/_history/1", "DocumentReference/n/_history/2", "Observation/o/_history/1"]), [
    "DocumentReference/n changed from version 1 to 2",
    "Observation/o was added",
  ]);
  assert.deepEqual(revisionDifference(["Observation/o/_history/1"], []), ["Observation/o is no longer present"]);
  const current = currentDecisions([
    { id: "d1", findingId: "f-a", action: "acknowledge", revisionKey: "k", at: 1 },
    { id: "d2", findingId: "f-a", action: "correct", text: "Measured twice", revisionKey: "k", at: 2 },
  ]);
  assert.equal(current["f-a"]!.action, "correct");
});

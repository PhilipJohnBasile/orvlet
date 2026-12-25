// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Hand-written synthetic FHIR R4 records for encounter review tests (specs/encounter-review.md,
// row 1535). Every person, encounter and value here is invented; nothing comes from a real record.
// Patient A has a high systolic pressure; patient B's record wrongly points one note and one reading
// at A's encounter (it must be excluded from A's review); patient C has a Composition note and a
// reading in a unit that cannot be compared.

const LOINC = "http://loinc.org";
const UCUM = "http://unitsofmeasure.org";

export type SyntheticResource = { resourceType: string; id: string } & Record<string, unknown>;

const text = (value: string) => Buffer.from(value, "utf8").toString("base64");

function note(id: string, patient: string, encounter: string, status: "preliminary" | "final", body: string, date: string): SyntheticResource {
  return {
    resourceType: "DocumentReference",
    id,
    status: "current",
    docStatus: status,
    type: { coding: [{ system: LOINC, code: "11506-3", display: "Progress note" }], text: "Progress note" },
    subject: { reference: `Patient/${patient}` },
    date,
    description: "Synthetic progress note",
    content: [{ attachment: { contentType: "text/plain; charset=utf-8", data: text(body) } }],
    context: { encounter: [{ reference: `Encounter/${encounter}` }] },
  };
}

function vital(id: string, patient: string, encounter: string, code: string, display: string, value: number, unit: string, at: string): SyntheticResource {
  return {
    resourceType: "Observation",
    id,
    status: "final",
    category: [{ coding: [{ system: "http://terminology.hl7.org/CodeSystem/observation-category", code: "vital-signs" }] }],
    code: { coding: [{ system: LOINC, code, display }], text: display },
    subject: { reference: `Patient/${patient}` },
    encounter: { reference: `Encounter/${encounter}` },
    effectiveDateTime: at,
    valueQuantity: { value, unit, system: UCUM, code: unit },
  };
}

export const NOTE_A1_V1 =
  "Follow-up for hypertension. Medications reviewed with the patient. Started on amlodipine 5 mg daily. Allergies: none known.";
/** The second version of A's note, written by the test harness through the server (not by Orvlet). */
export const NOTE_A1_V2 = `${NOTE_A1_V1} Addendum: home readings discussed.`;

export function syntheticResources(): SyntheticResource[] {
  return [
    { resourceType: "Patient", id: "syn-a", name: [{ given: ["Avery"], family: "Synthetic" }], birthDate: "1970-01-01", gender: "unknown" },
    { resourceType: "Patient", id: "syn-b", name: [{ given: ["Blake"], family: "Synthetic" }], birthDate: "1980-02-02", gender: "unknown" },
    { resourceType: "Patient", id: "syn-c", name: [{ given: ["Casey"], family: "Synthetic" }], birthDate: "1990-03-03", gender: "unknown" },
    {
      resourceType: "Encounter",
      id: "enc-a1",
      status: "in-progress",
      class: { system: "http://terminology.hl7.org/CodeSystem/v3-ActCode", code: "AMB" },
      subject: { reference: "Patient/syn-a" },
      period: { start: "2026-10-01T09:00:00Z", end: "2026-10-01T10:00:00Z" },
    },
    {
      resourceType: "Encounter",
      id: "enc-b1",
      status: "finished",
      class: { system: "http://terminology.hl7.org/CodeSystem/v3-ActCode", code: "AMB" },
      subject: { reference: "Patient/syn-b" },
      period: { start: "2026-10-02T14:00:00Z", end: "2026-10-02T14:30:00Z" },
    },
    {
      resourceType: "Encounter",
      id: "enc-c1",
      status: "finished",
      class: { system: "http://terminology.hl7.org/CodeSystem/v3-ActCode", code: "AMB" },
      subject: { reference: "Patient/syn-c" },
      period: { start: "2026-10-03T08:00:00Z", end: "2026-10-03T08:45:00Z" },
    },
    note("note-a1", "syn-a", "enc-a1", "preliminary", NOTE_A1_V1, "2026-10-01T09:50:00Z"),
    vital("bp-a1", "syn-a", "enc-a1", "8480-6", "Systolic blood pressure", 162, "mm[Hg]", "2026-10-01T09:10:00Z"),
    vital("wt-a1", "syn-a", "enc-a1", "29463-7", "Body weight", 176, "[lb_av]", "2026-10-01T09:05:00Z"),
    note("note-b1", "syn-b", "enc-b1", "final", "Blood pressure check. Medication review done. Continue current plan.", "2026-10-02T14:25:00Z"),
    vital("bp-b1", "syn-b", "enc-b1", "8480-6", "Systolic blood pressure", 124, "mm[Hg]", "2026-10-02T14:05:00Z"),
    // Inconsistent records: B's resources that point at A's encounter. They must never reach A's review.
    note("note-x", "syn-b", "enc-a1", "preliminary", "Blake's note filed against the wrong encounter. Prescribed warfarin.", "2026-10-01T09:55:00Z"),
    vital("bp-x", "syn-b", "enc-a1", "8480-6", "Systolic blood pressure", 201, "mm[Hg]", "2026-10-01T09:20:00Z"),
    {
      resourceType: "Composition",
      id: "comp-c1",
      status: "final",
      type: { coding: [{ system: LOINC, code: "11506-3", display: "Progress note" }] },
      subject: { reference: "Patient/syn-c" },
      encounter: { reference: "Encounter/enc-c1" },
      date: "2026-10-03T08:40:00Z",
      author: [{ display: "Synthetic Clinician" }],
      title: "Visit summary",
      section: [{ title: "Assessment", text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Seen for follow-up. Plan unchanged.</p></div>' } }],
    },
    vital("bp-c1", "syn-c", "enc-c1", "8480-6", "Systolic blood pressure", 17.5, "kPa", "2026-10-03T08:10:00Z"),
  ];
}

/** A FHIR transaction Bundle that PUTs every synthetic resource with its own id. */
export function syntheticTransaction(resources = syntheticResources()): Record<string, unknown> {
  return {
    resourceType: "Bundle",
    type: "transaction",
    entry: resources.map((resource) => ({ fullUrl: `${resource.resourceType}/${resource.id}`, resource, request: { method: "PUT", url: `${resource.resourceType}/${resource.id}` } })),
  };
}

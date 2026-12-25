// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Reads the explicitly selected encounter from a FHIR R4 server into the review snapshot
// (specs/encounter-review.md, "Connector"): versions, patient isolation, note text and observation
// values with units. Every resource that names another patient or encounter is excluded and listed.
import type { EncounterSnapshot, SnapshotNote, SnapshotObservation } from "@orvlet/shared/encounter-review";
import { ENCOUNTER_MAX_OBSERVATIONS } from "@orvlet/shared/encounter-review";
import { FhirReadError, type FhirReadClient, type FhirResource } from "./fhirReadClient.js";

const NOTE_TEXT_MAX_CHARS = 256 * 1024;
const UCUM = "http://unitsofmeasure.org";

export type NoteType = "DocumentReference" | "Composition";

/** Normalizes `Patient/a`, `https://base/Patient/a` and `Patient/a/_history/2` to `Patient/a`. */
export function localReference(reference: unknown, baseUrl: string): string | null {
  if (typeof reference !== "string" || !reference) return null;
  let value = reference.startsWith(`${baseUrl}/`) ? reference.slice(baseUrl.length + 1) : reference;
  const history = value.indexOf("/_history/");
  if (history >= 0) value = value.slice(0, history);
  return /^[A-Za-z]+\/[A-Za-z0-9\-.]{1,64}$/u.test(value) ? value : null;
}

export function versionOf(resource: FhirResource): string {
  const version = resource.meta?.versionId;
  if (typeof version !== "string" || !version) throw new FhirReadError(`The server did not report a version for ${resource.resourceType}/${resource.id ?? "?"}.`, "invalid");
  return version;
}

export const historyRef = (resource: FhirResource) => `${resource.resourceType}/${resource.id}/_history/${versionOf(resource)}`;

function patientDisplay(patient: FhirResource): string | undefined {
  const names = patient.name as Array<{ text?: string; given?: string[]; family?: string }> | undefined;
  const first = names?.[0];
  if (!first) return undefined;
  const text = first.text ?? [...(first.given ?? []), first.family ?? ""].join(" ").trim();
  return text ? text.slice(0, 120) : undefined;
}

function encounterRefsOf(resource: FhirResource): unknown[] {
  if (resource.resourceType === "DocumentReference") {
    const context = resource.context as { encounter?: Array<{ reference?: string }> } | undefined;
    return (context?.encounter ?? []).map((entry) => entry.reference);
  }
  return [(resource.encounter as { reference?: string } | undefined)?.reference];
}

/** Why a resource does not belong to the selected patient and encounter, or null when it does. */
export function isolationProblem(resource: FhirResource, patientRef: string, encounterRef: string, baseUrl: string): string | null {
  const subject = localReference((resource.subject as { reference?: string } | undefined)?.reference, baseUrl);
  if (subject !== patientRef) return subject ? "names another patient" : "names no patient";
  const encounters = encounterRefsOf(resource).map((reference) => localReference(reference, baseUrl));
  if (!encounters.includes(encounterRef)) return encounters.some(Boolean) ? "names another encounter" : "names no encounter";
  return null;
}

function stripMarkup(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/giu, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6])>/giu, "\n")
    .replace(/<[^>]*>/gu, " ")
    .replace(/&nbsp;/gu, " ")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, "'")
    .replace(/&amp;/gu, "&")
    .replace(/[ \t]+/gu, " ")
    .trim();
}

export function noteTitle(resource: FhirResource): string {
  if (resource.resourceType === "Composition" && typeof resource.title === "string") return resource.title.slice(0, 120);
  const description = typeof resource.description === "string" ? resource.description : undefined;
  const type = resource.type as { text?: string; coding?: Array<{ display?: string }> } | undefined;
  return (description ?? type?.text ?? type?.coding?.[0]?.display ?? `${resource.resourceType}/${resource.id}`).slice(0, 120);
}

export function noteStatus(resource: FhirResource): string | undefined {
  const value = resource.resourceType === "Composition" ? resource.status : resource.docStatus;
  return typeof value === "string" ? value : undefined;
}

export function noteDate(resource: FhirResource): string | undefined {
  return typeof resource.date === "string" ? resource.date : undefined;
}

/** The note's inline plain text, or null when there is none (an attachment URL is not fetched). */
export function noteText(resource: FhirResource): string | null {
  if (resource.resourceType === "Composition") {
    const parts: string[] = [];
    for (const section of (resource.section as Array<{ title?: string; text?: { div?: string } }> | undefined) ?? []) {
      const body = section.text?.div ? stripMarkup(section.text.div) : "";
      if (section.title || body) parts.push([section.title, body].filter(Boolean).join("\n"));
    }
    return parts.length ? parts.join("\n\n").slice(0, NOTE_TEXT_MAX_CHARS) : null;
  }
  for (const content of (resource.content as Array<{ attachment?: { contentType?: string; data?: string } }> | undefined) ?? []) {
    const attachment = content.attachment;
    if (!attachment?.data || !/^text\/(plain|markdown)\b/iu.test(attachment.contentType ?? "")) continue;
    try {
      return Buffer.from(attachment.data, "base64").toString("utf8").slice(0, NOTE_TEXT_MAX_CHARS);
    } catch {
      return null;
    }
  }
  return null;
}

export function snapshotObservation(resource: FhirResource): SnapshotObservation {
  const code = resource.code as { text?: string; coding?: Array<{ system?: string; code?: string; display?: string }> } | undefined;
  const quantity = resource.valueQuantity as { value?: number; unit?: string; code?: string; system?: string } | undefined;
  const effective =
    typeof resource.effectiveDateTime === "string"
      ? resource.effectiveDateTime
      : typeof (resource.effectivePeriod as { start?: string } | undefined)?.start === "string"
        ? (resource.effectivePeriod as { start: string }).start
        : typeof resource.effectiveInstant === "string"
          ? resource.effectiveInstant
          : undefined;
  const unit = quantity ? (quantity.system === UCUM && quantity.code ? quantity.code : (quantity.unit ?? quantity.code)) : undefined;
  return {
    reference: historyRef(resource),
    codes: (code?.coding ?? []).map((coding) => ({ ...(coding.system ? { system: coding.system } : {}), ...(coding.code ? { code: coding.code } : {}), ...(coding.display ? { display: coding.display } : {}) })),
    ...(code?.text || code?.coding?.[0]?.display ? { display: (code.text ?? code.coding![0]!.display)!.slice(0, 120) } : {}),
    ...(typeof resource.status === "string" ? { status: resource.status } : {}),
    ...(typeof quantity?.value === "number" && Number.isFinite(quantity.value) ? { value: quantity.value } : {}),
    ...(unit ? { unit } : {}),
    ...(effective ? { effective } : {}),
  };
}

const NOTE_LIST_ELEMENTS: Record<NoteType, string[]> = {
  DocumentReference: ["id", "meta", "subject", "context", "date", "description", "type", "docStatus", "status"],
  Composition: ["id", "meta", "subject", "encounter", "date", "title", "type", "status"],
};
const VERSION_ELEMENTS: Record<string, string[]> = {
  DocumentReference: ["id", "meta", "subject", "context"],
  Composition: ["id", "meta", "subject", "encounter"],
  Observation: ["id", "meta", "subject", "encounter"],
};

export interface EncounterHeader {
  patient: FhirResource;
  encounter: FhirResource;
  patientRef: string;
  encounterRef: string;
}

/** Reads the patient and the encounter and checks the encounter belongs to the patient. */
export async function readEncounterHeader(client: FhirReadClient, baseUrl: string, patientId: string, encounterId: string): Promise<EncounterHeader> {
  const patient = await client.read("Patient", patientId);
  const encounter = await client.read("Encounter", encounterId);
  versionOf(patient);
  versionOf(encounter);
  const patientRef = `Patient/${patientId}`;
  const subject = localReference((encounter.subject as { reference?: string } | undefined)?.reference, baseUrl);
  if (subject !== patientRef) throw new FhirReadError(`Encounter/${encounterId} does not belong to ${patientRef}; nothing was read from it.`, "refused");
  return { patient, encounter, patientRef, encounterRef: `Encounter/${encounterId}` };
}

export function encounterSummary(header: EncounterHeader): EncounterSnapshot["encounter"] {
  const period = header.encounter.period as { start?: string; end?: string } | undefined;
  return {
    reference: header.encounterRef,
    ...(period?.start ? { start: period.start } : {}),
    ...(period?.end ? { end: period.end } : {}),
    ...(typeof header.encounter.status === "string" ? { status: header.encounter.status } : {}),
  };
}

export function patientSummary(header: EncounterHeader): EncounterSnapshot["patient"] & { birthDate?: string } {
  const display = patientDisplay(header.patient);
  return { reference: header.patientRef, ...(display ? { display } : {}), ...(typeof header.patient.birthDate === "string" ? { birthDate: header.patient.birthDate } : {}) };
}

/** Lists the encounter's notes without their bodies; foreign resources are excluded. */
export async function listEncounterNotes(client: FhirReadClient, baseUrl: string, header: EncounterHeader): Promise<{ notes: FhirResource[]; excluded: Array<{ reference: string; reason: string }> }> {
  const notes: FhirResource[] = [];
  const excluded: Array<{ reference: string; reason: string }> = [];
  for (const type of ["DocumentReference", "Composition"] as const) {
    const found = await client.search(type, { encounter: header.encounterRef, _elements: NOTE_LIST_ELEMENTS[type].join(","), _count: "50" });
    for (const resource of found) {
      const problem = isolationProblem(resource, header.patientRef, header.encounterRef, baseUrl);
      if (problem) excluded.push({ reference: `${resource.resourceType}/${resource.id}`, reason: problem });
      else notes.push(resource);
    }
  }
  return { notes, excluded };
}

export interface ReadSnapshot {
  snapshot: EncounterSnapshot;
  /** `<Type>/<id>/_history/<v>` of the encounter, the selected notes and the observations used. */
  parts: string[];
  excluded: Array<{ reference: string; reason: string }>;
  noteStatuses: Array<{ reference: string; status?: string }>;
}

async function readObservations(client: FhirReadClient, baseUrl: string, header: EncounterHeader, codes: Array<{ system: string; code: string }>, elements?: string[]): Promise<{ kept: FhirResource[]; excluded: Array<{ reference: string; reason: string }> }> {
  if (!codes.length) return { kept: [], excluded: [] };
  const found = await client.search("Observation", {
    encounter: header.encounterRef,
    code: codes.map((code) => `${code.system}|${code.code}`).join(","),
    _count: "100",
    ...(elements ? { _elements: elements.join(",") } : {}),
  });
  if (found.length > ENCOUNTER_MAX_OBSERVATIONS) throw new FhirReadError(`The encounter has more than ${ENCOUNTER_MAX_OBSERVATIONS} matching observations.`, "invalid");
  const kept: FhirResource[] = [];
  const excluded: Array<{ reference: string; reason: string }> = [];
  for (const resource of found) {
    const problem = isolationProblem(resource, header.patientRef, header.encounterRef, baseUrl);
    if (problem) excluded.push({ reference: `Observation/${resource.id}`, reason: problem });
    else kept.push(resource);
  }
  return { kept, excluded };
}

function parseNoteRef(ref: string): { type: NoteType; id: string } {
  const match = /^(DocumentReference|Composition)\/([A-Za-z0-9\-.]{1,64})$/u.exec(ref);
  if (!match) throw new FhirReadError(`${ref} is not a DocumentReference or Composition reference.`, "invalid");
  return { type: match[1] as NoteType, id: match[2]! };
}

/** Reads everything the review needs: the selected notes in full and the coded observations. */
export async function readSnapshot(
  client: FhirReadClient,
  baseUrl: string,
  input: { patientId: string; encounterId: string; noteRefs: string[]; codes: Array<{ system: string; code: string }> },
): Promise<ReadSnapshot> {
  const header = await readEncounterHeader(client, baseUrl, input.patientId, input.encounterId);
  const parts = [historyRef(header.encounter)];
  const notes: SnapshotNote[] = [];
  const noteStatuses: ReadSnapshot["noteStatuses"] = [];
  for (const ref of input.noteRefs) {
    const { type, id } = parseNoteRef(ref);
    const resource = await client.read(type, id);
    const problem = isolationProblem(resource, header.patientRef, header.encounterRef, baseUrl);
    if (problem) throw new FhirReadError(`${ref} ${problem}; it cannot be reviewed with ${header.encounterRef}.`, "refused");
    parts.push(historyRef(resource));
    const status = noteStatus(resource);
    const date = noteDate(resource);
    noteStatuses.push({ reference: ref, ...(status ? { status } : {}) });
    notes.push({ reference: historyRef(resource), title: noteTitle(resource), ...(status ? { docStatus: status } : {}), ...(date ? { date } : {}), text: noteText(resource) });
  }
  const observations = await readObservations(client, baseUrl, header, input.codes);
  for (const resource of observations.kept) parts.push(historyRef(resource));
  return {
    snapshot: { patient: patientSummary(header), encounter: encounterSummary(header), notes, observations: observations.kept.map(snapshotObservation) },
    parts: parts.sort(),
    excluded: observations.excluded,
    noteStatuses,
  };
}

/** Re-reads only the versions (no note bodies, no values) to compare with a review's revision. */
export async function readRevisionParts(
  client: FhirReadClient,
  baseUrl: string,
  input: { patientId: string; encounterId: string; noteRefs: string[]; codes: Array<{ system: string; code: string }> },
): Promise<string[]> {
  const encounter = await client.read("Encounter", input.encounterId, ["id", "meta", "subject"]);
  const patientRef = `Patient/${input.patientId}`;
  if (localReference((encounter.subject as { reference?: string } | undefined)?.reference, baseUrl) !== patientRef) {
    throw new FhirReadError(`Encounter/${input.encounterId} no longer belongs to ${patientRef}.`, "refused");
  }
  const header: EncounterHeader = { patient: { resourceType: "Patient", id: input.patientId }, encounter, patientRef, encounterRef: `Encounter/${input.encounterId}` };
  const parts = [historyRef(encounter)];
  for (const ref of input.noteRefs) {
    const { type, id } = parseNoteRef(ref);
    const resource = await client.read(type, id, VERSION_ELEMENTS[type]);
    if (isolationProblem(resource, header.patientRef, header.encounterRef, baseUrl)) throw new FhirReadError(`${ref} no longer belongs to this encounter.`, "refused");
    parts.push(historyRef(resource));
  }
  const observations = await readObservations(client, baseUrl, header, input.codes, VERSION_ELEMENTS.Observation);
  for (const resource of observations.kept) parts.push(historyRef(resource));
  return parts.sort();
}

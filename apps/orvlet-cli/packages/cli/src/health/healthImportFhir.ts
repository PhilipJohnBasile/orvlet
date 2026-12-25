// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// FHIR R4 JSON (a Bundle or one resource) to health entries (specs/health-record-timeline.md).
import type { HealthCategory, HealthCode, HealthEntry } from "./healthModel.js";

type Json = Record<string, unknown>;
type Draft = Omit<HealthEntry, "id" | "sourceId">;

const asObject = (v: unknown): Json | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asString = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

function codeOf(concept: unknown): HealthCode | undefined {
  const c = asObject(concept);
  if (!c) return undefined;
  const codings = asArray(c.coding).map(asObject).filter((x): x is Json => !!x);
  const preferred = codings.find((x) => x.system === "http://loinc.org") ?? codings[0];
  const display = asString(c.text) ?? asString(preferred?.display) ?? asString(preferred?.code);
  if (!display) return undefined;
  return { system: asString(preferred?.system) ?? "", code: asString(preferred?.code) ?? "", display };
}

const firstDate = (...values: unknown[]): string | undefined => values.map(asString).find((v) => !!v);
const periodStart = (v: unknown): string | undefined => asString(asObject(v)?.start);

function observationCategory(resource: Json): HealthCategory {
  const codes = asArray(resource.category).flatMap((c) => asArray(asObject(c)?.coding)).map((c) => asObject(c)?.code);
  if (codes.includes("vital-signs")) return "vital";
  if (codes.includes("laboratory")) return "lab";
  if (codes.includes("activity")) return "activity";
  return "other";
}

function quantity(holder: Json): { value: number | null; valueText: string | null; unit: string | null } {
  const q = asObject(holder.valueQuantity);
  if (q && typeof q.value === "number") return { value: q.value, valueText: null, unit: asString(q.code) ?? asString(q.unit) ?? null };
  const concept = codeOf(holder.valueCodeableConcept);
  if (concept) return { value: null, valueText: concept.display, unit: null };
  const text = asString(holder.valueString) ?? (typeof holder.valueBoolean === "boolean" ? String(holder.valueBoolean) : undefined);
  return { value: null, valueText: text ?? null, unit: null };
}

function statusOf(resource: Json): string | undefined {
  return asString(resource.status) ?? codeOf(resource.clinicalStatus)?.code ?? undefined;
}

function fromResource(resource: Json, skip: (reason: string) => void): Draft[] {
  const type = asString(resource.resourceType) ?? "";
  const locator = `${type}/${asString(resource.id) ?? "?"}`;
  const status = statusOf(resource);
  const base = (category: HealthCategory, code: HealthCode | undefined, effective: string | undefined): Draft | undefined => {
    if (!code) {
      skip(`${type} without a code`);
      return undefined;
    }
    if (!effective) {
      skip(`${type} without a date`);
      return undefined;
    }
    return { locator, category, code, value: null, valueText: null, unit: null, effective, ...(status ? { status } : {}) };
  };
  switch (type) {
    case "Observation": {
      const effective = firstDate(resource.effectiveDateTime, resource.effectiveInstant, periodStart(resource.effectivePeriod), resource.issued);
      const category = observationCategory(resource);
      const components = asArray(resource.component).map(asObject).filter((x): x is Json => !!x);
      if (components.length > 0) {
        return components.flatMap((component, i) => {
          const entry = base(category, codeOf(component.code), effective);
          return entry ? [{ ...entry, locator: `${locator}/component[${i}]`, ...quantity(component) }] : [];
        });
      }
      const entry = base(category, codeOf(resource.code), effective);
      return entry ? [{ ...entry, ...quantity(resource) }] : [];
    }
    case "Condition": {
      const entry = base("condition", codeOf(resource.code), firstDate(resource.onsetDateTime, periodStart(resource.onsetPeriod), resource.recordedDate));
      return entry ? [entry] : [];
    }
    case "MedicationStatement":
    case "MedicationRequest": {
      const code = codeOf(resource.medicationCodeableConcept) ?? (asString(asObject(resource.medicationReference)?.display)
        ? { system: "", code: "", display: asString(asObject(resource.medicationReference)?.display)! }
        : undefined);
      const dosage = asString(asObject(asArray(resource.dosage ?? resource.dosageInstruction)[0])?.text);
      const entry = base("medication", code, firstDate(resource.effectiveDateTime, periodStart(resource.effectivePeriod), resource.authoredOn, resource.dateAsserted));
      return entry ? [{ ...entry, valueText: dosage ?? null }] : [];
    }
    case "Immunization": {
      const entry = base("immunization", codeOf(resource.vaccineCode), firstDate(resource.occurrenceDateTime, resource.recorded));
      return entry ? [entry] : [];
    }
    case "AllergyIntolerance": {
      const firstReaction = asObject(asArray(resource.reaction)[0]);
      const reaction = codeOf(asArray(firstReaction?.manifestation)[0]);
      const entry = base("allergy", codeOf(resource.code), firstDate(resource.onsetDateTime, resource.recordedDate, resource.lastOccurrence));
      return entry ? [{ ...entry, valueText: reaction?.display ?? null }] : [];
    }
    case "Procedure": {
      const entry = base("procedure", codeOf(resource.code), firstDate(resource.performedDateTime, periodStart(resource.performedPeriod)));
      return entry ? [entry] : [];
    }
    case "Encounter": {
      const entry = base("encounter", codeOf(asArray(resource.type)[0]) ?? codeOf(resource.serviceType), periodStart(resource.period));
      return entry ? [entry] : [];
    }
    case "Patient":
      skip("Patient (not a timeline record)");
      return [];
    default:
      skip(`unsupported resource ${type || "(none)"}`);
      return [];
  }
}

export function importFhir(text: string): { entries: Draft[]; skipped: Record<string, number> } {
  let root: Json | undefined;
  try {
    root = asObject(JSON.parse(text));
  } catch {
    throw new Error("The FHIR file is not valid JSON.");
  }
  if (!root || !asString(root.resourceType)) throw new Error("The file is not a FHIR resource (no resourceType).");
  const skipped: Record<string, number> = {};
  const skip = (reason: string) => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };
  const resources = root.resourceType === "Bundle"
    ? asArray(root.entry).map((e) => asObject(asObject(e)?.resource)).filter((r): r is Json => !!r)
    : [root];
  return { entries: resources.flatMap((r) => fromResource(r, skip)), skipped };
}

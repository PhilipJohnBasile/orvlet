// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Apple Health export.xml (specs/health-record-timeline.md): streamed, never loaded whole. Quantity
// types with a LOINC equivalent are coded in LOINC so they line up with clinical records.
import { streamXmlElements } from "../domain-workspace/xml.js";
import type { HealthCategory, HealthEntry } from "./healthModel.js";

const LOINC = "http://loinc.org";
const HK = "HealthKit";

const MAPPED: Record<string, { code: string; display: string; category: HealthCategory }> = {
  HKQuantityTypeIdentifierHeartRate: { code: "8867-4", display: "Heart rate", category: "vital" },
  HKQuantityTypeIdentifierBodyMass: { code: "29463-7", display: "Body weight", category: "vital" },
  HKQuantityTypeIdentifierHeight: { code: "8302-2", display: "Body height", category: "vital" },
  HKQuantityTypeIdentifierBodyMassIndex: { code: "39156-5", display: "Body mass index", category: "vital" },
  HKQuantityTypeIdentifierBloodPressureSystolic: { code: "8480-6", display: "Systolic blood pressure", category: "vital" },
  HKQuantityTypeIdentifierBloodPressureDiastolic: { code: "8462-4", display: "Diastolic blood pressure", category: "vital" },
  HKQuantityTypeIdentifierBodyTemperature: { code: "8310-5", display: "Body temperature", category: "vital" },
  HKQuantityTypeIdentifierOxygenSaturation: { code: "2708-6", display: "Oxygen saturation", category: "vital" },
  HKQuantityTypeIdentifierRespiratoryRate: { code: "9279-1", display: "Respiratory rate", category: "vital" },
  HKQuantityTypeIdentifierStepCount: { code: "55423-8", display: "Number of steps", category: "activity" },
};

const ACTIVITY_PREFIXES = [
  "HKQuantityTypeIdentifierDistance", "HKQuantityTypeIdentifierActiveEnergy", "HKQuantityTypeIdentifierBasalEnergy",
  "HKQuantityTypeIdentifierFlights", "HKQuantityTypeIdentifierAppleExercise", "HKQuantityTypeIdentifierAppleStand",
];

/** `2024-01-01 08:00:00 -0500` -> `2024-01-01T08:00:00-05:00`. */
export function appleDate(value: string | undefined): string | null {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-])(\d{2})(\d{2})$/u.exec(value?.trim() ?? "");
  if (!m) return null;
  return `${m[1]}T${m[2]}${m[3]}${m[4]}:${m[5]}`;
}

function humanize(type: string): string {
  return type.replace(/^HK(Quantity|Category|Correlation)TypeIdentifier/u, "").replace(/([a-z])([A-Z])/gu, "$1 $2");
}

export interface AppleImport {
  entries: Omit<HealthEntry, "id" | "sourceId">[];
  skipped: Record<string, number>;
}

export async function importAppleHealth(path: string, maxEntries: number): Promise<AppleImport> {
  const entries: AppleImport["entries"] = [];
  const skipped: Record<string, number> = {};
  const skip = (reason: string) => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };
  let records = 0;
  let workouts = 0;
  await streamXmlElements(path, new Set(["Record", "Workout", "ClinicalRecord"]), (name, a) => {
    if (entries.length >= maxEntries) throw new Error(`The export has more than ${maxEntries} records; nothing was imported.`);
    if (name === "ClinicalRecord") {
      skip("clinical record (import its FHIR file from clinical-records/)");
      return;
    }
    if (name === "Workout") {
      const index = workouts++;
      const start = appleDate(a.startDate);
      if (!start) return skip("workout without a valid date");
      const kind = (a.workoutActivityType ?? "HKWorkoutActivityTypeOther").replace(/^HKWorkoutActivityType/u, "");
      const duration = Number(a.duration);
      entries.push({
        locator: `Workout[${index}]`,
        category: "activity",
        code: { system: HK, code: a.workoutActivityType ?? "HKWorkoutActivityTypeOther", display: `Workout: ${kind}` },
        value: Number.isFinite(duration) ? duration : null,
        valueText: null,
        unit: a.durationUnit ?? null,
        effective: start,
        ...(appleDate(a.endDate) ? { end: appleDate(a.endDate)! } : {}),
      });
      return;
    }
    const index = records++;
    const type = a.type ?? "";
    const start = appleDate(a.startDate);
    if (!type || !start) return skip("record without a type or valid date");
    const mapped = MAPPED[type];
    const numeric = a.value !== undefined && a.value.trim() !== "" && Number.isFinite(Number(a.value)) ? Number(a.value) : null;
    let value = numeric;
    // HealthKit stores percentages as fractions with unit "%".
    if (type === "HKQuantityTypeIdentifierOxygenSaturation" && value !== null && value <= 1) value = Math.round(value * 10000) / 100;
    const category: HealthCategory = mapped?.category
      ?? (ACTIVITY_PREFIXES.some((p) => type.startsWith(p)) ? "activity" : type.startsWith("HKCategoryTypeIdentifierSleep") ? "activity" : "other");
    entries.push({
      locator: `Record[${index}] ${type}`,
      category,
      code: mapped ? { system: LOINC, code: mapped.code, display: mapped.display } : { system: HK, code: type, display: humanize(type) },
      value,
      valueText: numeric === null ? (a.value ?? null) : null,
      unit: a.unit ?? null,
      effective: start,
      ...(appleDate(a.endDate) && appleDate(a.endDate) !== start ? { end: appleDate(a.endDate)! } : {}),
      ...(a.sourceName ? { device: a.sourceName } : {}),
    });
  });
  if (records + workouts === 0 && Object.keys(skipped).length === 0) {
    throw new Error("The file has no Apple Health records (expected <HealthData> with <Record> elements).");
  }
  return { entries, skipped };
}

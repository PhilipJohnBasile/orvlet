// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// C-CDA (ClinicalDocument) sections to health entries (specs/health-record-timeline.md). The
// section is chosen by its templateId; each record keeps a section/entry/element locator.
import { child, childrenNamed, descendants, localName, parseXml, type XmlElement } from "../domain-workspace/xml.js";
import type { HealthCategory, HealthCode, HealthEntry } from "./healthModel.js";

type Draft = Omit<HealthEntry, "id" | "sourceId">;
const SECTION = "2.16.840.1.113883.10.20.22.2.";
const SECTIONS: Record<string, HealthCategory> = {
  "6.1": "allergy", "6": "allergy", "1.1": "medication", "1": "medication", "5.1": "condition", "5": "condition",
  "7.1": "procedure", "7": "procedure", "3.1": "lab", "3": "lab", "4.1": "vital", "4": "vital",
  "2.1": "immunization", "2": "immunization", "22.1": "encounter", "22": "encounter", "17": "other",
};
const SYSTEMS: Record<string, string> = {
  "2.16.840.1.113883.6.1": "http://loinc.org",
  "2.16.840.1.113883.6.96": "http://snomed.info/sct",
  "2.16.840.1.113883.6.88": "http://www.nlm.nih.gov/research/umls/rxnorm",
  "2.16.840.1.113883.12.292": "http://hl7.org/fhir/sid/cvx",
  "2.16.840.1.113883.6.12": "http://www.ama-assn.org/go/cpt",
  "2.16.840.1.113883.6.90": "http://hl7.org/fhir/sid/icd-10-cm",
};

/** HL7 TS `20141001103026-0500` -> `2014-10-01T10:30:26-05:00`; `20141001` -> `2014-10-01`. */
export function hl7Date(value: string | undefined): string | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(\d{2})?)?(?:\.\d+)?([+-]\d{4})?$/u.exec(value?.trim() ?? "");
  if (!m) return undefined;
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  if (!m[4]) return date;
  const zone = m[7] ? `${m[7].slice(0, 3)}:${m[7].slice(3)}` : "Z";
  return `${date}T${m[4]}:${m[5]}:${m[6] ?? "00"}${zone}`;
}

function codeFrom(el: XmlElement | undefined): HealthCode | undefined {
  if (!el || el.attrs.nullFlavor) {
    const translated = el ? child(el, "translation") : undefined;
    return translated ? codeFrom(translated) : undefined;
  }
  const display = el.attrs.displayName ?? child(el, "originalText")?.children.filter((c) => typeof c === "string").join("").trim() ?? el.attrs.code;
  if (!display) return undefined;
  return { system: SYSTEMS[el.attrs.codeSystem ?? ""] ?? el.attrs.codeSystem ?? "", code: el.attrs.code ?? "", display };
}

function effectiveOf(el: XmlElement | undefined): string | undefined {
  const time = el ? child(el, "effectiveTime") : undefined;
  if (!time) return undefined;
  return hl7Date(time.attrs.value) ?? hl7Date(child(time, "low")?.attrs.value) ?? hl7Date(child(time, "center")?.attrs.value);
}

function valueOf(observation: XmlElement): { value: number | null; valueText: string | null; unit: string | null } {
  const v = child(observation, "value");
  if (!v || v.attrs.nullFlavor) return { value: null, valueText: null, unit: null };
  const type = v.attrs["xsi:type"] ?? "";
  if (type === "PQ" && v.attrs.value !== undefined && Number.isFinite(Number(v.attrs.value))) {
    return { value: Number(v.attrs.value), valueText: null, unit: v.attrs.unit ?? null };
  }
  const coded = codeFrom(v);
  if (coded) return { value: null, valueText: coded.display, unit: null };
  const text = v.children.filter((c) => typeof c === "string").join("").trim();
  return { value: null, valueText: text || v.attrs.value || null, unit: null };
}

function sectionCategory(section: XmlElement): { category: HealthCategory; templateId: string } | undefined {
  for (const t of childrenNamed(section, "templateId")) {
    const root = t.attrs.root ?? "";
    if (root.startsWith(SECTION) && SECTIONS[root.slice(SECTION.length)]) return { category: SECTIONS[root.slice(SECTION.length)]!, templateId: root };
  }
  return undefined;
}

function consumableCode(admin: XmlElement): HealthCode | undefined {
  const material = descendants(admin, "manufacturedMaterial")[0];
  return codeFrom(material ? child(material, "code") : undefined);
}

function recordsOf(category: HealthCategory, entry: XmlElement): { el: XmlElement; code?: HealthCode; draft: Partial<Draft> }[] {
  const out: { el: XmlElement; code?: HealthCode; draft: Partial<Draft> }[] = [];
  if (category === "medication" || category === "immunization") {
    for (const admin of descendants(entry, "substanceAdministration").slice(0, 1)) {
      out.push({ el: admin, code: consumableCode(admin), draft: { status: child(admin, "statusCode")?.attrs.code } });
    }
  } else if (category === "allergy") {
    for (const obs of descendants(entry, "observation").filter((o) => child(o, "participant"))) {
      const entity = descendants(obs, "playingEntity")[0];
      const reaction = descendants(obs, "entryRelationship").map((r) => child(r, "observation")).find((o) => o && child(o, "value"));
      out.push({ el: obs, code: codeFrom(entity ? child(entity, "code") : undefined), draft: { valueText: reaction ? valueOf(reaction).valueText : null } });
    }
  } else if (category === "condition") {
    for (const obs of descendants(entry, "observation").slice(0, 1)) out.push({ el: obs, code: codeFrom(child(obs, "value")), draft: {} });
  } else if (category === "procedure" || category === "encounter") {
    const el = descendants(entry, category === "encounter" ? "encounter" : "procedure")[0] ?? descendants(entry, "act")[0] ?? descendants(entry, "observation")[0];
    if (el) out.push({ el, code: codeFrom(child(el, "code")), draft: {} });
  } else {
    for (const obs of descendants(entry, "observation")) out.push({ el: obs, code: codeFrom(child(obs, "code")), draft: valueOf(obs) });
  }
  return out;
}

export function importCcda(text: string): { entries: Draft[]; skipped: Record<string, number> } {
  const doc = parseXml(text);
  if (localName(doc.name) !== "ClinicalDocument") throw new Error("The file is not a C-CDA ClinicalDocument.");
  const skipped: Record<string, number> = {};
  const skip = (reason: string) => {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  };
  const entries: Draft[] = [];
  for (const section of descendants(doc, "section")) {
    const kind = sectionCategory(section);
    if (!kind) continue;
    if (section.attrs.nullFlavor) {
      skip(`${kind.category} section marked as no information`);
      continue;
    }
    childrenNamed(section, "entry").forEach((entry, n) => {
      const organizerDate = effectiveOf(descendants(entry, "organizer")[0]);
      recordsOf(kind.category, entry).forEach((record, m) => {
        const effective = effectiveOf(record.el) ?? organizerDate;
        if (record.el.attrs.nullFlavor || !record.code) return skip(`${kind.category} entry without a code`);
        if (!effective) return skip(`${kind.category} entry without a date`);
        entries.push({
          locator: `section[${kind.templateId}]/entry[${n}]/${localName(record.el.name)}[${m}]`,
          category: kind.category,
          code: record.code,
          value: record.draft.value ?? null,
          valueText: record.draft.valueText ?? null,
          unit: record.draft.unit ?? null,
          effective,
          ...(record.draft.status ? { status: record.draft.status } : {}),
        });
      });
    });
  }
  return { entries, skipped };
}
